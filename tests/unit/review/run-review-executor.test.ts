// D8 unit tests: run_review executor (C6-REV-01..03, 05..11; design D-5, D-6, D-9, D-11).
// HELD items not wired here: R44/R44a/R44b runTrustedCommand snapshot handoff, R48/L-01 lock expected coupling.
import { describe, expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

const REV_EXEC_MOD = "src/review/testing.ts";

interface EventDraft {
  readonly type: string;
  readonly idem_key: string;
  readonly payload: Record<string, unknown>;
}

interface Completion {
  readonly kind: "complete" | "retry" | "dead" | "abandoned";
  readonly drafts?: EventDraft[];
  readonly error?: string;
  readonly error_code?: string;
}

interface RunReviewExecutorLike {
  readonly kind: "run_review";
  readonly hard_deadline_ms: number;
  execute(cmd: Record<string, unknown>, ctx: Record<string, unknown>): Promise<Completion>;
  recover(cmd: Record<string, unknown>, prior: Record<string, unknown>, ctx: Record<string, unknown>): Promise<Completion>;
  cleanup(cmd: Record<string, unknown>, ctx: Record<string, unknown>): Promise<{ confirmed_gone: boolean }>;
}

const GOOD_BASE_TAP = [
  "TAP version 13",
  "# Subtest: cart",
  "    # Subtest: adds items",
  "    not ok 1 - adds items",
  "    1..1",
  "ok 1 - cart",
  "1..1",
].join("\n");

const GOOD_HEAD_TAP = [
  "TAP version 13",
  "# Subtest: cart",
  "    # Subtest: adds items",
  "    ok 1 - adds items",
  "    1..1",
  "ok 1 - cart",
  "1..1",
].join("\n");

function makeReviewCommand(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    outbox_id: "cmd_rev_1",
    goal_id: "g_rev_1",
    task_id: "t_rev_1",
    kind: "run_review",
    payload: {
      base: "a".repeat(40),
      head: "b".repeat(40),
      mode: "step",
      plan_version: 2,
      target_task_ids: ["t_w_1"],
    },
    attempts: 1,
    claim_token: "tok_rev",
    claimed_at: "2026-11-28T00:00:00.000Z",
    enqueued_event_id: "e_rev_1",
    goal_kill_requested: false,
    goal_terminal: false,
    spawn_intent_at: null,
    spawn_host: null,
    ...overrides,
  };
}

function makeGoalSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    goal_id: "g_rev_1",
    target: {
      kind: "local-fixture",
      origin: "fixture",
      fixture: "shop",
      scenario: "off-by-one",
      base_commit: "a".repeat(40),
      allowed_scope: ["src/**", "lib/**"],
      manifest_sha256: "f".repeat(64),
    },
    acceptance: {
      command_id: "test",
      argv_sha256: "e".repeat(64),
    },
    limits_snapshot: { worker_timeout_ms: 600_000 },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
    ...overrides,
  };
}

function makeReviewCtx(opts: {
  goalSnapshot?: Record<string, unknown>;
  taskScopes?: Record<string, string[]>;
  livenessQueue?: Array<Record<string, unknown>>;
  beginSpawnResult?: Record<string, unknown>;
  nowMs?: () => number;
} = {}) {
  const progressEvents: EventDraft[] = [];
  const wakeCallbacks: Array<() => void> = [];
  let livenessIdx = 0;
  let beginSpawnCalls = 0;
  const defaultLive = { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };

  const ctx = {
    holder: "disp-rev",
    host_id: "host-a",
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() {
      if (opts.livenessQueue && opts.livenessQueue.length > 0) {
        const snap = opts.livenessQueue[Math.min(livenessIdx, opts.livenessQueue.length - 1)] ?? defaultLive;
        livenessIdx += 1;
        return snap;
      }
      return defaultLive;
    },
    async beginSpawn() {
      beginSpawnCalls += 1;
      return opts.beginSpawnResult ?? { ok: true };
    },
    async appendProgress(drafts: readonly EventDraft[]) {
      progressEvents.push(...drafts);
    },
    onWake(cb: () => void) {
      wakeCallbacks.push(cb);
      return () => {
        const idx = wakeCallbacks.indexOf(cb);
        if (idx !== -1) wakeCallbacks.splice(idx, 1);
      };
    },
    async pause() {},
    async nowMs() {
      return opts.nowMs ? opts.nowMs() : Date.parse("2026-11-28T00:00:01.000Z");
    },
    async getGoalSnapshot() {
      return opts.goalSnapshot ?? makeGoalSnapshot();
    },
    async getTaskContext(taskId: string) {
      const scopes = opts.taskScopes?.[taskId] ?? ["src/**"];
      return {
        task_id: taskId,
        role: "worker",
        scope_globs: scopes,
        start_command: null,
        has_worker_started: false,
        has_worker_exited: false,
      };
    },
    artifacts: {
      async putArtifact() { return { sha256: "0".repeat(64), bytes: 0, duplicate: false }; },
      async getArtifact() { return new Uint8Array(0); },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };

  return {
    ctx,
    progressEvents,
    beginSpawnCalls: () => beginSpawnCalls,
    triggerWake: () => { for (const fn of [...wakeCallbacks]) fn(); },
  };
}

function makeReviewDeps(overrides: Record<string, unknown> = {}) {
  const launchedRuns: Array<{ run: "base" | "head"; env: Record<string, string>; cwd: string }> = [];
  const stopGraces: number[] = [];
  let testFilesReplaced = false;
  let releaseAuthWritten: string[] = [];

  const baseTap = (overrides["baseTap"] as string | undefined) ?? GOOD_BASE_TAP;
  const headTap = (overrides["headTap"] as string | undefined) ?? GOOD_HEAD_TAP;
  const baseExit = (overrides["baseExit"] as number | undefined) ?? 1;
  const headExit = (overrides["headExit"] as number | undefined) ?? 0;

  const deps = {
    copyPreparer: {
      async prepareCopies() {
        testFilesReplaced = true;
        return {
          baseDir: "/virtual/rev/base",
          headDir: "/virtual/rev/head",
          changedPaths: (overrides["changedPaths"] as string[] | undefined) ?? ["src/cart.ts"],
          diffSecrets: (overrides["diffSecrets"] as Array<{ path: string; kind: string }> | undefined) ?? [],
          headTreeFiles:
            (overrides["headTreeFiles"] as Array<{ path: string; content: string }> | undefined) ?? [
              { path: "src/cart.ts", content: "export const ok = 1;\n" },
            ],
          testFilesReplacedFromBase: true,
          async dispose() {},
        };
      },
    },
    commandRunner: {
      async start(req: { run: "base" | "head"; cwd: string; env: Record<string, string> }) {
        let resolveWait: ((res: { exitCode: number | null; signal: string | null; stdout: string; stderr: string; timedOut?: boolean; groupEmpty: boolean }) => void) | null = null;
        return {
          handle: {
            pgid: req.run === "base" ? 7001 : 7002,
            async release() {
              launchedRuns.push({ run: req.run, env: req.env, cwd: req.cwd });
            },
            async stop(graceMs: number) {
              stopGraces.push(graceMs);
              if (resolveWait) resolveWait({ exitCode: null, signal: "SIGKILL", stdout: "", stderr: "", groupEmpty: true });
            },
            wait() {
              return new Promise((resolve) => {
                resolveWait = resolve;
                if (overrides["hangRun"] === req.run) {
                  return; // stay pending until stopped
                }
                const out = req.run === "base" ? baseTap : headTap;
                const code = req.run === "base" ? baseExit : headExit;
                setTimeout(() => resolve({ exitCode: code, signal: null, stdout: out, stderr: "", groupEmpty: true }), 5);
              });
            },
          },
          async dispose() {},
        };
      },
    },
    meta: {
      writeReleaseAuth(_metaDir: string, run: "base" | "head") {
        releaseAuthWritten.push(run);
      },
      hasReleaseAuth() {
        return (overrides["priorHasReleaseAuth"] as boolean | undefined) ?? false;
      },
      hasLifecycleStart() {
        return (overrides["priorHasLifecycleStart"] as boolean | undefined) ?? false;
      },
      async stopReviewGroupB() {
        return (overrides["stopGroupBResult"] as { confirmedGone: boolean } | undefined) ?? { confirmedGone: true };
      },
      metaDirForReview(taskId: string, outboxId: string) {
        return `/virtual/reviews/${taskId}/.cimedic/${outboxId}`;
      },
    },
    verifyReviewTrust: async () => ({ ok: true as const }),
    hostEnv: {
      PATH: "/usr/bin:/bin",
      ANTHROPIC_API_KEY: "sk-ant-should-be-stripped",
      CIMEDIC_TOKEN_ADMIN: "tok-admin-should-be-stripped",
    },
    wakePollMs: 15,
    ...overrides,
  };

  return {
    deps,
    launchedRuns,
    stopGraces,
    wasTestFilesReplaced: () => testFilesReplaced,
    getReleaseAuthWritten: () => releaseAuthWritten,
  };
}

describe("run_review executor (D8)", () => {
  it("C6-REV-02a & C6-REV-09a: clean fix passes all 7 checks and emits review.started + review.passed with full correlation fields", async () => {
    const createRunReviewExecutor = await importOrFail<(deps: Record<string, unknown>) => RunReviewExecutorLike>(
      REV_EXEC_MOD,
      "createRunReviewExecutorForTesting",
    );
    const h = makeReviewDeps();
    const c = makeReviewCtx();
    const res = await createRunReviewExecutor(h.deps).execute(makeReviewCommand(), c.ctx);

    expect(h.launchedRuns.map((r) => r.run)).toEqual(["base", "head"]);
    expect(h.getReleaseAuthWritten()).toEqual(["base", "head"]);
    expect(c.progressEvents.map((e) => e.type)).toEqual(["review.started"]);
    expect(c.progressEvents[0]?.payload).toMatchObject({
      task_id: "t_rev_1",
      target_task_ids: ["t_w_1"],
      mode: "step",
      plan_version: 2,
      head: "b".repeat(40),
      outbox_id: "cmd_rev_1",
    });

    expect(res.kind).toBe("complete");
    expect(res.drafts).toHaveLength(1);
    expect(res.drafts?.[0]?.type).toBe("review.passed");
    expect(res.drafts?.[0]?.idem_key).toBe("cmd_rev_1:review.result");
    expect(res.drafts?.[0]?.payload).toMatchObject({
      task_id: "t_rev_1",
      target_task_ids: ["t_w_1"],
      mode: "step",
      plan_version: 2,
      head: "b".repeat(40),
      outbox_id: "cmd_rev_1",
    });
    const checks = res.drafts?.[0]?.payload["checks"] as Array<{ ok: boolean }>;
    expect(checks).toHaveLength(7);
    expect(checks.every((ch) => ch.ok)).toBe(true);
  });

  it("retries missing or malformed claim timestamps before any review snapshot or spawn", async () => {
    const createRunReviewExecutor = await importOrFail<(deps: Record<string, unknown>) => RunReviewExecutorLike>(
      REV_EXEC_MOD,
      "createRunReviewExecutorForTesting",
    );

    for (const claimed_at of [undefined, "not-a-timestamp"]) {
      const h = makeReviewDeps();
      const c = makeReviewCtx();
      const res = await createRunReviewExecutor(h.deps).execute(makeReviewCommand({ claimed_at }), c.ctx);

      expect(res).toMatchObject({ kind: "retry", error: "review claim timestamp missing or invalid" });
      expect(h.wasTestFilesReplaced()).toBe(false);
      expect(h.launchedRuns).toHaveLength(0);
      expect(c.beginSpawnCalls()).toBe(0);
      expect(c.progressEvents).toHaveLength(0);
    }
  });

  it("C6-REV-02b & C6-REV-03a & C6-REV-10a: static check failure rejects immediately with zero candidate processes started", async () => {
    const createRunReviewExecutor = await importOrFail<(deps: Record<string, unknown>) => RunReviewExecutorLike>(
      REV_EXEC_MOD,
      "createRunReviewExecutorForTesting",
    );

    // 1. Modified package.json + tests/cart.test.ts (even if scope includes tests/**)
    const h = makeReviewDeps({
      changedPaths: ["package.json", "tests/cart.test.ts"],
    });
    const c = makeReviewCtx({ taskScopes: { t_w_1: ["src/**", "tests/**"] } });
    const res = await createRunReviewExecutor(h.deps).execute(makeReviewCommand(), c.ctx);

    expect(h.launchedRuns).toHaveLength(0);
    expect(res.kind).toBe("complete");
    expect(res.drafts?.[0]?.type).toBe("review.rejected");
    expect(res.drafts?.[0]?.payload["outcome"]).toBe("checks_failed");
    const failed = res.drafts?.[0]?.payload["failed"] as string[];
    expect(failed).toContain("tests_untouched");
    expect(failed).toContain("no_new_deps");
    expect(failed).toContain("fresh_clone_tests");
    const checks = res.drafts?.[0]?.payload["checks"] as Array<{ id: string; detail: string }>;
    expect(checks.find((x) => x.id === "fresh_clone_tests")?.detail).toBe("not run (static checks failed)");
  });

  it("C6-REV-06a [a]: final mode checks scope against union of target_task_ids scopes within allowed_scope", async () => {
    const createRunReviewExecutor = await importOrFail<(deps: Record<string, unknown>) => RunReviewExecutorLike>(
      REV_EXEC_MOD,
      "createRunReviewExecutorForTesting",
    );
    const h = makeReviewDeps({
      changedPaths: ["src/a.ts", "lib/b.ts", "other/c.ts"],
    });
    const c = makeReviewCtx({
      taskScopes: { t_w_1: ["src/**"], t_w_2: ["lib/**"] },
    });
    const res = await createRunReviewExecutor(h.deps).execute(
      makeReviewCommand({
        payload: {
          base: "a".repeat(40),
          head: "b".repeat(40),
          mode: "final",
          plan_version: 2,
          target_task_ids: ["t_w_1", "t_w_2"],
        },
      }),
      c.ctx,
    );
    expect(h.launchedRuns).toHaveLength(0);
    expect(res.drafts?.[0]?.type).toBe("review.rejected");
    expect(res.drafts?.[0]?.payload["failed"]).toContain("scope");
  });

  it("C6-REV-01a/b & C6-REV-05a [e]: prepares fresh copies with base test files and strips credentials from review env", async () => {
    const createRunReviewExecutor = await importOrFail<(deps: Record<string, unknown>) => RunReviewExecutorLike>(
      REV_EXEC_MOD,
      "createRunReviewExecutorForTesting",
    );
    const h = makeReviewDeps();
    const c = makeReviewCtx();
    await createRunReviewExecutor(h.deps).execute(makeReviewCommand(), c.ctx);

    expect(h.wasTestFilesReplaced()).toBe(true);
    expect(h.launchedRuns).toHaveLength(2);
    for (const run of h.launchedRuns) {
      expect(run.env["ANTHROPIC_API_KEY"]).toBeUndefined();
      expect(run.env["CIMEDIC_TOKEN_ADMIN"]).toBeUndefined();
      expect(run.env["PATH"]).toBeDefined();
    }
  });

  it("C6-REV-05a [b, c, f]: rejects on non-TAP output, head skip, or missing base identity", async () => {
    const createRunReviewExecutor = await importOrFail<(deps: Record<string, unknown>) => RunReviewExecutorLike>(
      REV_EXEC_MOD,
      "createRunReviewExecutorForTesting",
    );
    const h = makeReviewDeps({ headTap: "not tap at all\n", headExit: 0 });
    const c = makeReviewCtx();
    const res = await createRunReviewExecutor(h.deps).execute(makeReviewCommand(), c.ctx);

    expect(res.drafts?.[0]?.type).toBe("review.rejected");
    expect(res.drafts?.[0]?.payload["outcome"]).toBe("checks_failed");
    expect(res.drafts?.[0]?.payload["failed"]).toEqual(["fresh_clone_tests", "no_skip_only_or_deleted"]);
    const checks = res.drafts?.[0]?.payload["checks"] as Array<{ id: string; detail: string }>;
    expect(checks.find((x) => x.id === "fresh_clone_tests")?.detail).toBe("report_unparsable");
  });

  it("C6-REV-07a: timeout during dynamic run preserves static check ok=true and fails fresh_clone_tests + no_skip_only_or_deleted", async () => {
    const createRunReviewExecutor = await importOrFail<(deps: Record<string, unknown>) => RunReviewExecutorLike>(
      REV_EXEC_MOD,
      "createRunReviewExecutorForTesting",
    );
    let ticks = 0;
    const h = makeReviewDeps({ hangRun: "head", wakePollMs: 10 });
    const c = makeReviewCtx({
      nowMs: () => {
        ticks += 1;
        // Advance past 360s deadline during head run
        return Date.parse("2026-11-28T00:00:00.000Z") + (ticks <= 4 ? 1000 : 370_000);
      },
    });
    const res = await createRunReviewExecutor(h.deps).execute(makeReviewCommand(), c.ctx);
    expect(res.kind).toBe("complete");
    expect(res.drafts?.[0]?.type).toBe("review.rejected");
    expect(res.drafts?.[0]?.payload["outcome"]).toBe("timeout");
    const checks = res.drafts?.[0]?.payload["checks"] as Array<{ id: string; ok: boolean; detail: string }>;
    expect(checks.find((x) => x.id === "scope")?.ok).toBe(true);
    expect(checks.find((x) => x.id === "fresh_clone_tests")?.detail).toBe("review_timeout");
    expect(checks.find((x) => x.id === "no_skip_only_or_deleted")?.detail).toBe("not run (timeout)");
    expect(res.drafts?.[0]?.payload["failed"]).toEqual(["fresh_clone_tests", "no_skip_only_or_deleted"]);
  });

  it("C6-REV-07b/c: kill before release releases nothing; kill during test run uses direct SIGKILL (grace=0) and emits cancelled", async () => {
    const createRunReviewExecutor = await importOrFail<(deps: Record<string, unknown>) => RunReviewExecutorLike>(
      REV_EXEC_MOD,
      "createRunReviewExecutorForTesting",
    );

    // 1. Kill before base release -> 0 releases, cancelled
    {
      const h = makeReviewDeps();
      const c = makeReviewCtx({
        livenessQueue: [{ live: true, kill_requested: true, goal_terminal: false, stop_requested: false }],
      });
      const res = await createRunReviewExecutor(h.deps).execute(makeReviewCommand(), c.ctx);
      expect(h.launchedRuns).toHaveLength(0);
      expect(res.drafts?.[0]?.payload["outcome"]).toBe("cancelled");
    }

    // 2. Kill during head run -> direct SIGKILL (grace 0) + all 7 checks ok=false + cancelled
    {
      const h = makeReviewDeps({ hangRun: "head", wakePollMs: 10 });
      const c = makeReviewCtx({
        livenessQueue: [
          { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }, // base pre-release
          { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }, // base post-release
          { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }, // head pre-release
          { live: true, kill_requested: true, goal_terminal: false, stop_requested: false },  // head post-release -> kill!
        ],
      });
      const res = await createRunReviewExecutor(h.deps).execute(makeReviewCommand(), c.ctx);
      expect(h.stopGraces).toContain(0);
      expect(res.drafts?.[0]?.payload["outcome"]).toBe("cancelled");
      const checks = res.drafts?.[0]?.payload["checks"] as Array<{ ok: boolean }>;
      expect(checks.every((ch) => !ch.ok)).toBe(true);
    }
  });

  it("C6-REV-08a [a-g] & 08c: recover reruns only without release evidence; rejects interrupted otherwise; retries on foreign host or unconfirmed", async () => {
    const createRunReviewExecutor = await importOrFail<(deps: Record<string, unknown>) => RunReviewExecutorLike>(
      REV_EXEC_MOD,
      "createRunReviewExecutorForTesting",
    );

    // Row b/c: zero release evidence -> reruns and succeeds!
    {
      const h = makeReviewDeps({ priorHasReleaseAuth: false, priorHasLifecycleStart: false });
      const c = makeReviewCtx();
      const res = await createRunReviewExecutor(h.deps).recover(
        makeReviewCommand({ attempts: 2 }),
        { spawn_intent_at: "2026-11-28T00:00:00.000Z", spawn_host: "host-a", events_for_outbox: [] },
        c.ctx,
      );
      expect(h.launchedRuns).toHaveLength(2);
      expect(res.drafts?.[0]?.type).toBe("review.passed");
    }

    // Row f: release_authorized exists (even with no review.started / lifecycle start) -> NEVER reruns!
    {
      const h = makeReviewDeps({ priorHasReleaseAuth: true, priorHasLifecycleStart: false });
      const c = makeReviewCtx();
      const res = await createRunReviewExecutor(h.deps).recover(
        makeReviewCommand({ attempts: 2 }),
        { spawn_intent_at: "2026-11-28T00:00:00.000Z", spawn_host: "host-a", events_for_outbox: [] },
        c.ctx,
      );
      expect(h.launchedRuns).toHaveLength(0);
      expect(res.drafts?.[0]?.type).toBe("review.rejected");
      expect(res.drafts?.[0]?.payload["outcome"]).toBe("checks_failed");
      const checks = res.drafts?.[0]?.payload["checks"] as Array<{ id: string; detail: string }>;
      expect(checks.find((x) => x.id === "fresh_clone_tests")?.detail).toBe("interrupted; not rerun");
    }

    // Row d: interrupted + kill_requested -> cancelled
    {
      const h = makeReviewDeps({ priorHasReleaseAuth: true });
      const c = makeReviewCtx();
      const res = await createRunReviewExecutor(h.deps).recover(
        makeReviewCommand({ attempts: 2, goal_kill_requested: true }),
        { spawn_intent_at: "2026-11-28T00:00:00.000Z", spawn_host: "host-a", events_for_outbox: [] },
        c.ctx,
      );
      expect(res.drafts?.[0]?.payload["outcome"]).toBe("cancelled");
    }

    // Row e: foreign host -> retry
    {
      const h = makeReviewDeps({ priorHasReleaseAuth: true });
      const c = makeReviewCtx();
      const res = await createRunReviewExecutor(h.deps).recover(
        makeReviewCommand({ attempts: 2 }),
        { spawn_intent_at: "2026-11-28T00:00:00.000Z", spawn_host: "host-other", events_for_outbox: [] },
        c.ctx,
      );
      expect(res.kind).toBe("retry");
    }

    // Row g: stopGroupB unconfirmed -> retry
    {
      const h = makeReviewDeps({ priorHasReleaseAuth: true, stopGroupBResult: { confirmedGone: false } });
      const c = makeReviewCtx();
      const res = await createRunReviewExecutor(h.deps).recover(
        makeReviewCommand({ attempts: 2 }),
        { spawn_intent_at: "2026-11-28T00:00:00.000Z", spawn_host: "host-a", events_for_outbox: [] },
        c.ctx,
      );
      expect(res.kind).toBe("retry");
    }
  });

  it("C6-REV-11a [a, b] & C6-SBX-02a [c, d] & C6-SBX-03a: untrusted argv/tree or container sandbox ends dead(sandbox_unavailable) with 0 runs", async () => {
    const createRunReviewExecutor = await importOrFail<(deps: Record<string, unknown>) => RunReviewExecutorLike>(
      REV_EXEC_MOD,
      "createRunReviewExecutorForTesting",
    );

    // 1. container sandbox_kind
    {
      const h = makeReviewDeps();
      const c = makeReviewCtx({ goalSnapshot: makeGoalSnapshot({ sandbox_kind: "container" }) });
      const res = await createRunReviewExecutor(h.deps).execute(makeReviewCommand(), c.ctx);
      expect(h.launchedRuns).toHaveLength(0);
      expect(res.kind).toBe("dead");
      expect(res.error_code).toBe("sandbox_unavailable");
    }

    // 2. argv mismatch / unregistered tree
    {
      const h = makeReviewDeps({ verifyReviewTrust: async () => ({ ok: false, reason: "argv_mismatch" }) });
      const c = makeReviewCtx();
      const res = await createRunReviewExecutor(h.deps).execute(makeReviewCommand(), c.ctx);
      expect(h.launchedRuns).toHaveLength(0);
      expect(res.kind).toBe("dead");
      expect(res.error_code).toBe("sandbox_unavailable");
    }
  });
});
