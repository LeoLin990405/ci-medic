// run_review CommandExecutor (C6-REV-01..03, 05..11; design D-5, D-6, D-9, D-11).
// Strict hexagonal application service: zero adapter imports, zero cross-context internal imports.
// R8-04: Public createRunReviewExecutor executes Stage 2 dynamically whenever wired with a verified
// TrustedReviewCommandRunner (backed by runTrustedCommand) + TRUSTED.lock binding, while continuing
// to fail closed (dead{sandbox_unavailable}) against unverified raw commandRunner injections.
// H-18 stopwait holds ONLY: shim.after_go pause, exact S5 start count, SBX-02a[k] stop-lane enqueue, L-01.
import { redact, requiredSandbox } from "../../shared-kernel/index.js";
import {
  evaluateReleaseEvidence,
  reviewHeadCustodyOutboxId,
  reviewHeadMetaDir,
  type ClaimedCommand,
  type CommandExecutor,
  type Completion,
  type EventDraft,
  type ExecContext,
  type GoalSnapshot,
  type HostRunStateReadResult,
  type PriorTrace,
  type ReleaseAuthState,
} from "../../execution/index.js";
import { ALL_CHECK_IDS, type ReviewCheckId, type ReviewCheckResult } from "../domain/review-run.js";
import {
  buildCancelledChecks,
  buildInterruptedChecks,
  buildSnapshotFailChecks,
  buildTimeoutChecks,
  evaluateStaticChecks,
  matchReviewGlob,
} from "../domain/static-checks.js";
import { compareBaseAndHeadTests, parseTapOutput, type LockComparisonInput } from "../domain/tap-core.js";
import type {
  ReviewCommandOutcome,
  ReviewCommandRunner,
  ReviewCopyPreparer,
  ReviewMetaPort,
  TrustedReviewBinding,
  TrustedReviewCommandRunner,
} from "../ports/review-runtime.js";
import type { ParsedTestCase, TapParser } from "../ports/tap-parser.js";

export const RUN_REVIEW_HARD_DEADLINE_MS = 360_000;
const BASE_RUN_BUDGET_MS = 120_000;
const HEAD_CLEANUP_RESERVE_MS = 20_000;
const MIN_HEAD_RUN_MS = 10_000;
/** R28-06: Stage-1 (pre-spawn / beginSpawn / handoff) independent 30s bound. */
const STAGE_1_MS = 30_000;

function hostMonotonicMs(): number {
  const hrBig = (process as unknown as { hrtime?: { bigint?: () => bigint } }).hrtime?.bigint;
  if (typeof hrBig === "function") {
    return Number(hrBig() / 1_000_000n);
  }
  return Math.floor(performance.now());
}

export type RunReviewBase =
  | { readonly kind: "fixture" | "integration"; readonly commit: string }
  | string;

export interface RunReviewPayload {
  readonly task_id?: string;
  readonly base: RunReviewBase;
  readonly head: string;
  readonly mode: "step" | "final";
  readonly plan_version: number;
  readonly target_task_ids: readonly string[];
  readonly diff_artifacts?: readonly string[];
  readonly scope_globs?: readonly string[];
  readonly acceptance?: { readonly command_id: string; readonly argv_sha256: string };
}

const HEX40_RE = /^[0-9a-f]{40}$/;

function extractBaseCommit(base: RunReviewBase): string | null {
  const commit = typeof base === "string" ? base : base?.commit;
  return typeof commit === "string" && HEX40_RE.test(commit) ? commit : null;
}

export interface ReviewTrustResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly trustedBinding?: TrustedReviewBinding;
}

export interface RunReviewExecutorDeps {
  readonly copyPreparer: ReviewCopyPreparer;
  readonly commandRunner?: ReviewCommandRunner;
  readonly trustedCommandRunner?: TrustedReviewCommandRunner;
  readonly meta: ReviewMetaPort;
  readonly tapParser?: TapParser;
  readonly computeIdsSha256?: (tests: readonly ParsedTestCase[]) => string;
  readonly verifyReviewTrust?: (
    goal: GoalSnapshot,
    baseCommit: string,
    headCommit: string,
    cwd?: string,
    baseKind?: "fixture" | "integration",
  ) => Promise<ReviewTrustResult>;
  readonly hostEnv?: Record<string, string | undefined>;
  readonly testGlobs?: readonly string[];
  readonly knownSecrets?: readonly string[];
  readonly hardDeadlineMs?: number;
  readonly wakePollMs?: number;
  /** R29-06: override the unified Stage-1 claim deadline (default 30s) — test-only short budgets. */
  readonly stage1DeadlineMs?: number;
}

const PROTECTED_PATH_GLOBS: readonly string[] = [
  ".github/**",
  ".gitlab-ci.yml",
  ".circleci/**",
  ".agentware.toml",
  "**/.git",
  "**/.git/**",
  "**/.gitmodules",
  "**/package-lock.json",
  "**/npm-shrinkwrap.json",
  "**/yarn.lock",
  "**/pnpm-lock.yaml",
  "**/package.json",
  "**/node_modules/**",
  "**/.env",
  "**/.env.*",
];

const ALLOWED_REVIEW_ENV_KEYS = new Set<string>([
  "PATH",
  "LANG",
  "LC_ALL",
  "TZ",
  "TERM",
  "HOME",
  "TMPDIR",
  "NO_COLOR",
  "FORCE_COLOR",
  "CI",
]);

export function sanitizeReviewEnv(hostEnv?: Record<string, string | undefined>): Record<string, string> {
  const safe: Record<string, string> = {
    PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    LC_ALL: "C",
    TZ: "UTC",
  };
  if (!hostEnv) return safe;
  for (const [k, v] of Object.entries(hostEnv)) {
    if (v === undefined) continue;
    if (!ALLOWED_REVIEW_ENV_KEYS.has(k)) continue;
    safe[k] = v;
  }
  return safe;
}

function reviewScopePermits(
  filePath: string,
  unionTaskGlobs: readonly string[],
  allowedGlobs: readonly string[],
): boolean {
  if (PROTECTED_PATH_GLOBS.some((g) => matchReviewGlob(filePath, g))) return false;
  if (!unionTaskGlobs.some((g) => matchReviewGlob(filePath, g))) return false;
  return allowedGlobs.some((g) => matchReviewGlob(filePath, g));
}

function correlationFields(cmd: ClaimedCommand<RunReviewPayload>): Record<string, unknown> {
  return {
    task_id: cmd.task_id,
    target_task_ids: [...cmd.payload.target_task_ids],
    mode: cmd.payload.mode,
    plan_version: cmd.payload.plan_version,
    head: cmd.payload.head,
    outbox_id: cmd.outbox_id,
  };
}

function redactReviewChecks(
  checks: readonly ReviewCheckResult[],
  knownSecrets: readonly string[],
): ReviewCheckResult[] {
  return checks.map((c) => ({
    id: c.id,
    ok: c.ok,
    detail: redact(c.detail, knownSecrets).text,
  }));
}

function makeReviewResultDraft(
  cmd: ClaimedCommand<RunReviewPayload>,
  kind: "passed" | "rejected",
  checks: readonly ReviewCheckResult[],
  outcome?: "checks_failed" | "cancelled" | "timeout",
  knownSecrets: readonly string[] = [],
): EventDraft {
  const safeChecks = redactReviewChecks(checks, knownSecrets);
  const failed = safeChecks.filter((c) => !c.ok).map((c) => c.id);
  if (kind === "passed") {
    return {
      type: "review.passed",
      v: 1,
      actor: "reviewer",
      task_id: cmd.task_id,
      causation_id: cmd.enqueued_event_id,
      idem_key: `${cmd.outbox_id}:review.result`,
      payload: {
        ...correlationFields(cmd),
        checks: safeChecks,
      },
    };
  }
  return {
    type: "review.rejected",
    v: 1,
    actor: "reviewer",
    task_id: cmd.task_id,
    causation_id: cmd.enqueued_event_id,
    idem_key: `${cmd.outbox_id}:review.result`,
    payload: {
      ...correlationFields(cmd),
      outcome: outcome ?? "checks_failed",
      checks: safeChecks,
      failed,
    },
  };
}

function hardDeadlineCompletion(cmd: ClaimedCommand<RunReviewPayload>): Completion {
  return {
    kind: "complete",
    drafts: [makeReviewResultDraft(cmd, "rejected", buildTimeoutChecks(null, "executor hard deadline"), "timeout")],
  };
}

function raceHardDeadline<T>(
  signal: ExecContext["signal"],
  work: Promise<T>,
  timeoutMs?: number,
): Promise<T | "hard_deadline"> {
  if (signal.aborted) return Promise.resolve("hard_deadline");
  return new Promise((resolve, reject) => {
    const timer =
      timeoutMs !== undefined && timeoutMs > 0
        ? setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve("hard_deadline");
          }, timeoutMs)
        : null;
    const onAbort = (): void => {
      if (timer) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve("hard_deadline");
    };
    signal.addEventListener("abort", onAbort);
    work.then(
      (value) => {
        if (timer) clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve(signal.aborted ? "hard_deadline" : value);
      },
      (err) => {
        if (timer) clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) resolve("hard_deadline");
        else reject(err);
      },
    );
  });
}

/**
 * R29-06: minimal structural abort controller (the project's Node shim exposes no global AbortController).
 * Produces an ExecContext["signal"]-shaped signal the dispatcher's beginSpawn can subscribe to.
 */
function createStage1AbortController(): { readonly signal: ExecContext["signal"]; abort(): void } {
  let aborted = false;
  const listeners = new Set<() => void>();
  const signal: ExecContext["signal"] = {
    get aborted() {
      return aborted;
    },
    addEventListener(_type, fn) {
      listeners.add(fn);
    },
    removeEventListener(_type, fn) {
      listeners.delete(fn);
    },
  };
  return {
    signal,
    abort() {
      if (aborted) return;
      aborted = true;
      for (const fn of [...listeners]) {
        try {
          fn();
        } catch {
          // a subscriber throwing must not block the remaining listeners
        }
      }
    },
  };
}

/**
 * R29-06: race work against BOTH the external ctx.signal (hard deadline / kill → terminal timeout) and
 * the internal unified Stage-1 claim deadline (→ retry, never a terminal draft). The two are distinct:
 * an external abort still yields hardDeadlineCompletion, while a Stage-1 budget miss yields retry so a
 * hung beginSpawn / unconfirmed base→head cleanup never emits a terminal rejection with lost evidence.
 */
function raceStage1<T>(
  ctxSignal: ExecContext["signal"],
  stage1Signal: ExecContext["signal"],
  work: Promise<T>,
): Promise<T | "hard_deadline" | "stage1_deadline"> {
  if (ctxSignal.aborted) return Promise.resolve("hard_deadline");
  if (stage1Signal.aborted) return Promise.resolve("stage1_deadline");
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      ctxSignal.removeEventListener("abort", onCtx);
      stage1Signal.removeEventListener("abort", onStage1);
    };
    const settle = (value: T | "hard_deadline" | "stage1_deadline"): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const onCtx = (): void => settle("hard_deadline");
    const onStage1 = (): void => settle("stage1_deadline");
    ctxSignal.addEventListener("abort", onCtx);
    stage1Signal.addEventListener("abort", onStage1);
    work.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(ctxSignal.aborted ? "hard_deadline" : stage1Signal.aborted ? "stage1_deadline" : value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (ctxSignal.aborted) resolve("hard_deadline");
        else if (stage1Signal.aborted) resolve("stage1_deadline");
        else reject(err);
      },
    );
  });
}

function completionForNonOkStage(
  cmd: ClaimedCommand<RunReviewPayload>,
  stage:
    | { readonly status: "abandoned" }
    | { readonly status: "cancelled" }
    | { readonly status: "snapshot_mismatch" }
    | { readonly status: "unconfirmed" }
    | { readonly status: "interrupted" }
    | { readonly status: "timeout"; readonly detail: "review_timeout" | "executor hard deadline" },
  staticChecks: readonly ReviewCheckResult[],
): Completion {
  if (stage.status === "abandoned") return { kind: "abandoned" };
  if (stage.status === "unconfirmed") return { kind: "retry", error: "review process unconfirmed" };
  if (stage.status === "interrupted") {
    return {
      kind: "complete",
      drafts: [makeReviewResultDraft(cmd, "rejected", buildInterruptedChecks(staticChecks), "checks_failed")],
    };
  }
  if (stage.status === "cancelled") {
    return {
      kind: "complete",
      drafts: [makeReviewResultDraft(cmd, "rejected", buildCancelledChecks(), "cancelled")],
    };
  }
  if (stage.status === "snapshot_mismatch") {
    return {
      kind: "complete",
      drafts: [makeReviewResultDraft(cmd, "rejected", buildSnapshotFailChecks(), "checks_failed")],
    };
  }
  return {
    kind: "complete",
    drafts: [makeReviewResultDraft(cmd, "rejected", buildTimeoutChecks(staticChecks, stage.detail), "timeout")],
  };
}

function deriveWorktreeAllowed(goal: GoalSnapshot): boolean {
  return (
    goal.sandbox_kind === "worktree" &&
    requiredSandbox(goal.target, goal.flags_snapshot) === "worktree" &&
    goal.flags_snapshot["worker.real"] !== true
  );
}

function buildRunReviewExecutor(
  deps: RunReviewExecutorDeps,
  allowUnverifiedTestRunner: boolean,
): CommandExecutor<RunReviewPayload> {
  const hardDeadlineMs = deps.hardDeadlineMs ?? RUN_REVIEW_HARD_DEADLINE_MS;
  const wakePollMs = deps.wakePollMs ?? 250;
  const stage1DeadlineMs = deps.stage1DeadlineMs ?? STAGE_1_MS;
  const tapParser: TapParser = deps.tapParser ?? { parse: parseTapOutput };

  async function collectUnionScopes(
    cmd: ClaimedCommand<RunReviewPayload>,
    ctx: ExecContext,
    stage1Signal?: ExecContext["signal"],
  ): Promise<
    | {
        readonly ok: true;
        readonly scopes: string[];
        readonly targetOutboxIds: string[];
        readonly startedOutboxIds: string[];
        readonly goalTaskIds: string[];
        readonly goalOutboxIds: string[];
        readonly hasActiveTargetTask: boolean;
      }
    | { readonly ok: false; readonly reason: string }
  > {
    if (cmd.payload.target_task_ids.length === 0) {
      return { ok: false, reason: "run_review missing target_task_ids" };
    }
    const union: string[] = [];
    const targetOutboxIds: string[] = [];
    // R20-03 (A1 #4 / A2 #3 / C6-SBX-02a[j], R44b①): collect REAL start evidence from TaskContext
    // (`has_worker_started` or a recorded `spawn_intent_at`) so a started+exited Worker whose local
    // release/ledger records are missing still fails closed at snapshot admission (never "never started").
    const startedOutboxIds: string[] = [];
    let hasActiveTargetTask = false;
    // R30-04: when a Stage-1 claim signal is supplied, every pre-read is bounded by it (retry on miss).
    const racePrep = <T>(work: Promise<T>): Promise<T | "hard_deadline" | "stage1_deadline"> =>
      stage1Signal ? raceStage1(ctx.signal, stage1Signal, work) : raceHardDeadline(ctx.signal, work);
    for (const targetTaskId of cmd.payload.target_task_ids) {
      const taskRead = await racePrep(Promise.resolve(ctx.getTaskContext(targetTaskId)));
      if (taskRead === "hard_deadline") {
        return { ok: false, reason: "executor hard deadline" };
      }
      if (taskRead === "stage1_deadline") {
        return { ok: false, reason: "stage-1 claim deadline exceeded during scope collection" };
      }
      const taskCtx = taskRead;
      if (!taskCtx) {
        return { ok: false, reason: `missing target task context: ${targetTaskId}` };
      }
      const targetOutboxId = taskCtx.start_command?.outbox_id;
      if (targetOutboxId && !targetOutboxIds.includes(targetOutboxId)) {
        targetOutboxIds.push(targetOutboxId);
      }
      if (
        targetOutboxId &&
        (taskCtx.has_worker_started || taskCtx.start_command?.spawn_intent_at != null) &&
        !startedOutboxIds.includes(targetOutboxId)
      ) {
        startedOutboxIds.push(targetOutboxId);
      }
      if (
        taskCtx.start_command?.state === "running" ||
        (taskCtx.has_worker_started && !taskCtx.has_worker_exited)
      ) {
        hasActiveTargetTask = true;
      }
      for (const glob of taskCtx.scope_globs) {
        if (!union.includes(glob)) union.push(glob);
      }
    }
    const goalTaskIds = [...cmd.payload.target_task_ids];
    const goalOutboxIds = [...targetOutboxIds];
    if (deps.meta.enumerateGoalHostStartRecords) {
      for (const rec of deps.meta.enumerateGoalHostStartRecords(cmd.goal_id)) {
        if (!goalTaskIds.includes(rec.taskId)) goalTaskIds.push(rec.taskId);
        if (!goalOutboxIds.includes(rec.outboxId)) goalOutboxIds.push(rec.outboxId);
        if (cmd.payload.target_task_ids.includes(rec.taskId)) continue;
        const siblingRead = await racePrep(Promise.resolve(ctx.getTaskContext(rec.taskId)));
        if (siblingRead === "hard_deadline") {
          return { ok: false, reason: "executor hard deadline" };
        }
        if (siblingRead === "stage1_deadline") {
          return { ok: false, reason: "stage-1 claim deadline exceeded during scope collection" };
        }
        const siblingCtx = siblingRead;
        if (!siblingCtx) continue;
        if (
          (siblingCtx.has_worker_started || siblingCtx.start_command?.spawn_intent_at != null) &&
          !startedOutboxIds.includes(rec.outboxId)
        ) {
          startedOutboxIds.push(rec.outboxId);
        }
      }
    }
    // R23-06 / R24-01 (C6-SBX-02a[j], R44b①): also discover sibling Tasks from the AUTHORITATIVE
    // Goal/task start context. A non-target sibling whose ONLY evidence is an authoritative start
    // record (zero local host-run files, unmarked processes) must still enter clearance. An unreadable
    // authoritative source fails closed with retry before any copy or snapshot.
    if (deps.meta.enumerateGoalAuthoritativeTaskStarts) {
      const read = await racePrep(
        Promise.resolve(deps.meta.enumerateGoalAuthoritativeTaskStarts(cmd.goal_id)),
      );
      if (read === "hard_deadline") {
        return { ok: false, reason: "executor hard deadline" };
      }
      if (read === "stage1_deadline") {
        return { ok: false, reason: "stage-1 claim deadline exceeded during scope collection" };
      }
      const records = Array.isArray(read)
        ? read
        : "status" in read && read.status === "ok" && Array.isArray(read.starts)
          ? read.starts
          : null;
      if (!records) {
        return { ok: false, reason: "authoritative task starts unreadable" };
      }
      for (const rec of records) {
        if (!goalTaskIds.includes(rec.taskId)) goalTaskIds.push(rec.taskId);
        if (!goalOutboxIds.includes(rec.outboxId)) goalOutboxIds.push(rec.outboxId);
        if (rec.started && !startedOutboxIds.includes(rec.outboxId)) {
          startedOutboxIds.push(rec.outboxId);
        }
      }
    }
    if (union.length === 0) {
      return { ok: false, reason: "empty union scope_globs for target_task_ids" };
    }
    return {
      ok: true,
      scopes: union,
      targetOutboxIds,
      startedOutboxIds,
      goalTaskIds,
      goalOutboxIds,
      hasActiveTargetTask,
    };
  }

  async function runSingleReviewStage(params: {
    cmd: ClaimedCommand<RunReviewPayload>;
    ctx: ExecContext;
    goal: GoalSnapshot;
    baseCommit: string;
    verifyTrust: NonNullable<RunReviewExecutorDeps["verifyReviewTrust"]>;
    run: "base" | "head";
    cwd: string;
    metaDir: string;
    env: Record<string, string>;
    stageTimeoutMs: number;
    hardDeadlineAtMs: number;
    emitReviewStarted: boolean;
    goalTaskIds: readonly string[];
    goalOutboxIds: readonly string[];
  }): Promise<
    | { readonly status: "ok"; readonly outcome: ReviewCommandOutcome }
    | { readonly status: "abandoned" }
    | { readonly status: "cancelled" }
    | { readonly status: "snapshot_mismatch" }
    | { readonly status: "unconfirmed" }
    | { readonly status: "interrupted" }
    | { readonly status: "timeout"; readonly detail: "review_timeout" | "executor hard deadline" }
  > {
    const { cmd, ctx, goal, baseCommit, verifyTrust, run, cwd, metaDir, env, stageTimeoutMs, hardDeadlineAtMs, emitReviewStarted } = params;
    const stageMetaDir = run === "head" ? reviewHeadMetaDir(metaDir) : metaDir;
    const stageCustodyOutboxId = run === "head" ? reviewHeadCustodyOutboxId(cmd.outbox_id) : cmd.outbox_id;
    if (!deps.commandRunner) {
      return { status: "snapshot_mismatch" };
    }
    const startedCmd = await deps.commandRunner.start({
      goalId: cmd.goal_id,
      taskId: cmd.task_id,
      outboxId: stageCustodyOutboxId,
      run,
      cwd,
      env,
      timeoutMs: stageTimeoutMs,
    });
    ctx.scope.register({
      dispose: async () => {
        await startedCmd.dispose();
      },
    });

    // C6-REV-07c [a] / design D-1: closed pause point strictly AFTER commandRunner.start() (OS spawn)
    // and BEFORE pre-release trust re-verification & final assertLive.
    await ctx.pause("disp.after_os_spawn");

    // 1. Trust re-verification BEFORE the final locked liveness check (R2-4 / Auditor2 C4)
    const reTrust = await verifyTrust(goal, baseCommit, cmd.payload.head, cwd);
    if (!reTrust.ok || !deriveWorktreeAllowed(goal)) {
      await startedCmd.handle.stop(0);
      await startedCmd.dispose();
      return { status: "snapshot_mismatch" };
    }

    // R5-02 (A1 #3 / R47): Sample clock offset and prepare exit promise + abort supervision BEFORE
    // locked assertLive({ lock: true }) so ZERO normal awaits run between assertLive and release()!
    const preCheckCtxNowMs = await ctx.nowMs();
    const preCheckWallMs = Date.now();
    const clockOffsetMs = preCheckCtxNowMs - preCheckWallMs;
    const syncNowMs = (): number => Date.now() + clockOffsetMs;

    let stopReason: "cancelled" | "abandoned" | "timeout_local" | "timeout_hard" | null = null;
    let stopIssued = false;
    let done = false;
    let releaseInitiated = false;

    // R4-2 (A1-#2 / A2-C2): Bounded stop escalation when review stop pipe fails or launcher hangs.
    let stopEscalationTimer: ReturnType<typeof setTimeout> | null = null;
    let resolveStopEscalation: ((o: ReviewCommandOutcome) => void) | null = null;
    const stopEscalationPromise = new Promise<ReviewCommandOutcome>((resolve) => {
      resolveStopEscalation = resolve;
    });

    function armReviewStopEscalation(delayMs: number): void {
      if (done || stopEscalationTimer !== null) return;
      stopEscalationTimer = setTimeout(() => {
        stopEscalationTimer = null;
        resolveStopEscalation?.({
          exitCode: null,
          signal: null,
          stdout: "",
          stderr: "",
          groupEmpty: false,
        });
      }, Math.max(0, delayMs));
    }

    async function safeStopReviewHandle(): Promise<boolean> {
      let sent = true;
      try {
        const res = await startedCmd.handle.stop(0);
        if (res === false) {
          sent = false;
        }
      } catch {
        sent = false;
      }
      armReviewStopEscalation(sent ? Math.min(500, Math.max(100, hardDeadlineAtMs - Date.now())) : 50);
      return sent;
    }

    async function checkControl(): Promise<void> {
      if (done) return;
      if (ctx.signal.aborted) {
        stopReason = "timeout_hard";
        if (!stopIssued) {
          stopIssued = true;
          await safeStopReviewHandle();
        }
        return;
      }
      let now: number;
      try {
        now = await ctx.nowMs();
      } catch {
        now = syncNowMs();
      }
      if (now >= hardDeadlineAtMs) {
        stopReason = "timeout_local";
        if (!stopIssued) {
          stopIssued = true;
          await safeStopReviewHandle();
        }
        return;
      }
      let live: Awaited<ReturnType<ExecContext["assertLive"]>>;
      try {
        live = await ctx.assertLive();
      } catch {
        return;
      }
      if (!live.live) {
        stopReason = "abandoned";
        if (!stopIssued) {
          stopIssued = true;
          await safeStopReviewHandle();
        }
        return;
      }
      if (live.kill_requested || live.goal_terminal || live.stop_requested) {
        // C6-REV-07b: direct SIGKILL (grace 0) for review process
        stopReason = "cancelled";
        if (!stopIssued) {
          stopIssued = true;
          await safeStopReviewHandle();
        }
      }
    }

    function triggerCheckControl(): void {
      void checkControl().catch(() => {});
    }

    const waitPromise = startedCmd.handle.wait();
    const onAbort = (): void => {
      if (releaseInitiated) {
        triggerCheckControl();
      }
    };
    ctx.signal.addEventListener("abort", onAbort);

    let unsubWake: (() => void) | null = null;
    let poll: ReturnType<typeof setInterval> | null = null;
    let outcome: ReviewCommandOutcome;
    try {
      if (ctx.signal.aborted || syncNowMs() >= hardDeadlineAtMs) {
        await startedCmd.handle.stop(0);
        await startedCmd.dispose();
        return {
          status: "timeout",
          detail: ctx.signal.aborted ? "executor hard deadline" : "review_timeout",
        };
      }

      // 2. Final locked liveness check strictly AFTER trust verification & immediately BEFORE release auth (R47, A1-#1 / A2-C5)
      const preLive = await ctx.assertLive({ lock: true });
      if (!preLive.live) {
        await startedCmd.handle.stop(0);
        await startedCmd.dispose();
        return { status: "abandoned" };
      }
      if (preLive.kill_requested || preLive.goal_terminal || preLive.stop_requested) {
        await startedCmd.handle.stop(0);
        await startedCmd.dispose();
        return { status: "cancelled" };
      }

      // Only spec-defined pause point permitted between locked assertLive and release()
      await ctx.pause("disp.between_recheck_and_release");

      // R5-02: Synchronous abort & deadline check with ZERO await gap before writeReleaseAuth & release()!
      if (ctx.signal.aborted || syncNowMs() >= hardDeadlineAtMs) {
        await startedCmd.handle.stop(0);
        await startedCmd.dispose();
        return {
          status: "timeout",
          detail: ctx.signal.aborted ? "executor hard deadline" : "review_timeout",
        };
      }

      // Persist fsync'd release authorization synchronously BEFORE release (R47, INV-RR-4, ZERO await ctx.nowMs()!)
      deps.meta.writeReleaseAuth(stageMetaDir, run, new Date(syncNowMs()).toISOString());

      releaseInitiated = true;
      unsubWake = ctx.onWake(triggerCheckControl);
      poll = setInterval(triggerCheckControl, wakePollMs);

      try {
        await startedCmd.handle.release();
      } catch (releaseErr) {
        if (!stopIssued) {
          stopIssued = true;
          await safeStopReviewHandle();
        }
        await Promise.race([waitPromise, new Promise<void>((r) => setTimeout(() => r(), 1500))]);
        const stopped = await deps.meta.stopReviewGroupB({
          metaDir: stageMetaDir,
          outboxId: stageCustodyOutboxId,
          isKill: true,
        });
        if (!stopped.confirmedGone) {
          return { status: "unconfirmed" };
        }
        if ((releaseErr as { refusedReason?: string }).refusedReason === "snapshot_mismatch") {
          return { status: "snapshot_mismatch" };
        }
        if (stopReason === "abandoned") return { status: "abandoned" };
        if (stopReason === "cancelled") return { status: "cancelled" };
        if (stopReason === "timeout_hard") return { status: "timeout", detail: "executor hard deadline" };
        if (stopReason === "timeout_local") return { status: "timeout", detail: "review_timeout" };
        return { status: "interrupted" };
      }

      if (emitReviewStarted) {
        try {
          await ctx.appendProgress([
            {
              type: "review.started",
              v: 1,
              actor: "reviewer",
              task_id: cmd.task_id,
              causation_id: cmd.enqueued_event_id,
              idem_key: `${cmd.outbox_id}:review.started`,
              payload: correlationFields(cmd),
            },
          ]);
        } catch (err) {
          if (!stopIssued) {
            stopIssued = true;
            await safeStopReviewHandle();
          }
          const postStopOutcome = await Promise.race<ReviewCommandOutcome | null>([
            waitPromise,
            new Promise<null>((r) => setTimeout(() => r(null), 1500)),
          ]);
          if (postStopOutcome?.groupEmpty !== true) {
            await deps.meta.stopReviewGroupB({ metaDir: stageMetaDir, outboxId: stageCustodyOutboxId, isKill: true });
          }
          if ((err as { code?: string }).code === "StaleClaim") {
            return { status: "abandoned" };
          }
          throw err;
        }
      }

      await ctx.pause("review.after_started");

      // Immediate post-release liveness check (R47)
      await checkControl();

      outcome = await Promise.race([waitPromise, stopEscalationPromise]);
    } finally {
      done = true;
      if (stopEscalationTimer) {
        clearTimeout(stopEscalationTimer);
        stopEscalationTimer = null;
      }
      if (poll) clearInterval(poll);
      unsubWake?.();
      ctx.signal.removeEventListener("abort", onAbort);
    }

    // R3-7 (A1 #7): Explicitly verify process group is confirmed empty before emitting cancelled/timeout/passed!
    if (outcome.groupEmpty !== true) {
      const stopped = await deps.meta.stopReviewGroupB({
        metaDir: stageMetaDir,
        outboxId: stageCustodyOutboxId,
        isKill: true,
      });
      if (!stopped.confirmedGone) {
        return { status: "unconfirmed" };
      }
    }

    if (stopReason === "abandoned") return { status: "abandoned" };
    if (stopReason === "cancelled") return { status: "cancelled" };
    if (stopReason === "timeout_hard") return { status: "timeout", detail: "executor hard deadline" };
    if (stopReason === "timeout_local" || outcome.timedOut) return { status: "timeout", detail: "review_timeout" };
    return { status: "ok", outcome };
  }

  async function runTrustedReviewStage(params: {
    cmd: ClaimedCommand<RunReviewPayload>;
    ctx: ExecContext;
    goal: GoalSnapshot;
    baseCommit: string;
    baseKind: "fixture" | "integration";
    verifyTrust: NonNullable<RunReviewExecutorDeps["verifyReviewTrust"]>;
    trustedRunner: TrustedReviewCommandRunner;
    binding: TrustedReviewBinding;
    run: "base" | "head";
    cwd: string;
    metaDir: string;
    env: Record<string, string>;
    stageTimeoutMs: number;
    hardDeadlineAtMs: number;
    emitReviewStarted: boolean;
    goalTaskIds: readonly string[];
    goalOutboxIds: readonly string[];
    goalStartedOutboxIds: readonly string[];
  }): Promise<
    | { readonly status: "ok"; readonly outcome: ReviewCommandOutcome & { readonly treeHash: string } }
    | { readonly status: "abandoned" }
    | { readonly status: "cancelled" }
    | { readonly status: "snapshot_mismatch" }
    | { readonly status: "unconfirmed" }
    | { readonly status: "interrupted" }
    | { readonly status: "timeout"; readonly detail: "review_timeout" | "executor hard deadline" }
  > {
    const {
      cmd,
      ctx,
      goal,
      baseCommit,
      baseKind,
      verifyTrust,
      trustedRunner,
      binding,
      run,
      cwd,
      metaDir,
      env,
      stageTimeoutMs,
      hardDeadlineAtMs,
      emitReviewStarted,
      goalTaskIds,
      goalOutboxIds,
      goalStartedOutboxIds,
    } = params;
    const stageMetaDir = run === "head" ? reviewHeadMetaDir(metaDir) : metaDir;
    const stageCustodyOutboxId = run === "head" ? reviewHeadCustodyOutboxId(cmd.outbox_id) : cmd.outbox_id;

    type PreReleaseAbort =
      | { readonly status: "abandoned" }
      | { readonly status: "cancelled" }
      | { readonly status: "snapshot_mismatch" }
      | { readonly status: "timeout"; readonly detail: "review_timeout" | "executor hard deadline" };

    let preReleaseAbort: PreReleaseAbort | null = null;
    let stopReason: "cancelled" | "abandoned" | "timeout_local" | "timeout_hard" | null = null;
    let stopIssued = false;
    let done = false;
    let releaseInitiated = false;
    let activeStop: ((graceMs: number, deadlineMonoMs?: number) => Promise<boolean>) | null = null;
    let unsubWake: (() => void) | null = null;
    let poll: ReturnType<typeof setInterval> | null = null;
    let clockOffsetMs = 0;
    const syncNowMs = (): number => Date.now() + clockOffsetMs;

    let independentReclaimTimer: ReturnType<typeof setTimeout> | null = null;
    let independentReclaimStarted = false;
    let sharedReclaimDeadlineMonoMs: number | null = null;
    let resolveIndependentReclaim: ((res: { readonly confirmedGone: boolean }) => void) | null = null;
    const independentReclaimPromise = new Promise<{ readonly confirmedGone: boolean }>((resolve) => {
      resolveIndependentReclaim = resolve;
    });

    function runIndependentReclaimNow(effectiveDeadlineMono: number): void {
      if (done) return;
      const compatDeadlineMs = Date.now() + Math.max(0, effectiveDeadlineMono - hostMonotonicMs());
      void deps.meta
        .stopReviewGroupB({
          metaDir: stageMetaDir,
          outboxId: stageCustodyOutboxId,
          isKill: true,
          goalId: cmd.goal_id,
          taskId: cmd.task_id,
          deadlineMs: compatDeadlineMs,
          deadlineMonoMs: effectiveDeadlineMono,
          allowGracefulLauncherDrainMs: 380,
        })
        .then((stopped) => {
          resolveIndependentReclaim?.({ confirmedGone: stopped.confirmedGone });
        })
        .catch(() => {
          resolveIndependentReclaim?.({ confirmedGone: false });
        });
    }

    function armIndependentReviewReclaim(delayMs = 0, deadlineMonoMs?: number): void {
      if (done || independentReclaimStarted) return;
      independentReclaimStarted = true;
      const effectiveDeadlineMono = deadlineMonoMs ?? sharedReclaimDeadlineMonoMs ?? (hostMonotonicMs() + 850);
      sharedReclaimDeadlineMonoMs = effectiveDeadlineMono;
      if (delayMs <= 0) {
        runIndependentReclaimNow(effectiveDeadlineMono);
        return;
      }
      independentReclaimTimer = setTimeout(() => {
        independentReclaimTimer = null;
        runIndependentReclaimNow(effectiveDeadlineMono);
      }, delayMs);
    }

    async function safeStopActive(): Promise<void> {
      // R11-05 / R12-01 / R13-02 (A1 C3, A2 #4, #5): Capture ONE shared monotonic <1000ms deadline on first
      // kill observation and pass it to BOTH activeStop(0, effectiveDeadlineMono) AND independent stopReviewGroupB!
      const effectiveDeadlineMono = sharedReclaimDeadlineMonoMs ?? (hostMonotonicMs() + 850);
      sharedReclaimDeadlineMonoMs = effectiveDeadlineMono;
      armIndependentReviewReclaim(0, effectiveDeadlineMono);
      if (activeStop) {
        void Promise.resolve(activeStop(0, effectiveDeadlineMono)).catch(() => false);
      }
    }

    async function checkControl(): Promise<void> {
      if (done) return;
      if (ctx.signal.aborted) {
        stopReason = "timeout_hard";
        if (!stopIssued) {
          stopIssued = true;
          await safeStopActive();
        }
        return;
      }
      let now: number;
      try {
        now = await ctx.nowMs();
      } catch {
        now = syncNowMs();
      }
      if (now >= hardDeadlineAtMs) {
        stopReason = "timeout_local";
        if (!stopIssued) {
          stopIssued = true;
          await safeStopActive();
        }
        return;
      }
      let live: Awaited<ReturnType<ExecContext["assertLive"]>>;
      try {
        live = await ctx.assertLive();
      } catch {
        return;
      }
      if (!live.live) {
        stopReason = "abandoned";
        if (!stopIssued) {
          stopIssued = true;
          await safeStopActive();
        }
        return;
      }
      if (live.kill_requested || live.goal_terminal || live.stop_requested) {
        stopReason = "cancelled";
        if (!stopIssued) {
          stopIssued = true;
          await safeStopActive();
        }
      }
    }

    function triggerCheckControl(): void {
      void checkControl().catch(() => {});
    }

    const onAbort = (): void => {
      // R25-02: a hard abort during a pre-release query is a timeout, and it must stop Group A
      // even though release has not been initiated yet.
      if (!stopReason) stopReason = "timeout_hard";
      triggerCheckControl();
    };
    ctx.signal.addEventListener("abort", onAbort);

    let startedAppendError: unknown = null;
    let staleClaimOnStarted = false;
    try {
      const stagePromise = trustedRunner.runTrustedStage({
        binding,
        role: run,
        srcDir: cwd,
        goalId: cmd.goal_id,
        taskId: cmd.task_id,
        outboxId: cmd.outbox_id,
        goalTaskIds,
        goalOutboxIds,
        // R20-03 (A1 #4 / A2 #3): forward real start evidence into base/head snapshot admission.
        goalStartedOutboxIds,
        ...(run === "head" ? { includeSelfOutboxInActiveCheck: true } : {}),
        metaDir,
        ...(run === "head"
          ? { custodyMetaDir: stageMetaDir, custodyOutboxId: stageCustodyOutboxId }
          : {}),
        env,
        timeoutMs: stageTimeoutMs,
        signal: ctx.signal,
        beforeRelease: async ({ stop }) => {
          activeStop = stop;
          await ctx.pause("disp.after_os_spawn");
          const reTrustRead = await raceHardDeadline(
            ctx.signal,
            Promise.resolve(verifyTrust(goal, baseCommit, cmd.payload.head, cwd, baseKind)),
          );
          if (reTrustRead === "hard_deadline") {
            preReleaseAbort = { status: "timeout", detail: "executor hard deadline" };
            return { abort: true };
          }
          const reTrust = reTrustRead;
          if (!reTrust.ok || !deriveWorktreeAllowed(goal)) {
            preReleaseAbort = { status: "snapshot_mismatch" };
            return { abort: true };
          }
          const preNow = await ctx.nowMs();
          clockOffsetMs = preNow - Date.now();
          if (ctx.signal.aborted || syncNowMs() >= hardDeadlineAtMs) {
            preReleaseAbort = {
              status: "timeout",
              detail: ctx.signal.aborted ? "executor hard deadline" : "review_timeout",
            };
            return { abort: true };
          }
          const preLive = await ctx.assertLive({ lock: true });
          if (!preLive.live) {
            preReleaseAbort = { status: "abandoned" };
            return { abort: true };
          }
          if (preLive.kill_requested || preLive.goal_terminal || preLive.stop_requested) {
            preReleaseAbort = { status: "cancelled" };
            return { abort: true };
          }
          await ctx.pause("disp.between_recheck_and_release");
          if (ctx.signal.aborted || syncNowMs() >= hardDeadlineAtMs) {
            preReleaseAbort = {
              status: "timeout",
              detail: ctx.signal.aborted ? "executor hard deadline" : "review_timeout",
            };
            return { abort: true };
          }
          deps.meta.writeReleaseAuth(stageMetaDir, run, new Date(syncNowMs()).toISOString());
          releaseInitiated = true;
          unsubWake = ctx.onWake(triggerCheckControl);
          poll = setInterval(triggerCheckControl, wakePollMs);
          return undefined;
        },
        afterStarted: async ({ stop }) => {
          activeStop = stop;
          // R10-02 (A2 #2): Re-check kill/cancel/timeout IMMEDIATELY after release BEFORE awaiting
          // review.started appendProgress or review.after_started pause!
          await checkControl();
          if (stopIssued || done) {
            return;
          }
          if (emitReviewStarted) {
            try {
              await ctx.appendProgress([
                {
                  type: "review.started",
                  v: 1,
                  actor: "reviewer",
                  task_id: cmd.task_id,
                  causation_id: cmd.enqueued_event_id,
                  idem_key: `${cmd.outbox_id}:review.started`,
                  payload: correlationFields(cmd),
                },
              ]);
            } catch (err) {
              if ((err as { code?: string }).code === "StaleClaim") {
                staleClaimOnStarted = true;
                stopReason = "abandoned";
              } else {
                startedAppendError = err;
              }
              if (!stopIssued) {
                stopIssued = true;
                await safeStopActive();
              }
              return;
            }
          }
          await ctx.pause("review.after_started");
          await checkControl();
        },
      });

      const stageOrReclaim = await Promise.race([
        stagePromise.then((stageRes) => ({ source: "stage" as const, stageRes })),
        independentReclaimPromise.then((reclaim) => ({ source: "reclaim" as const, reclaim })),
      ]);

      let stageRes: Awaited<typeof stagePromise>;
      if (stageOrReclaim.source === "reclaim") {
        if (stageOrReclaim.reclaim.confirmedGone) {
          void stagePromise.catch(() => {});
          if (staleClaimOnStarted || stopReason === "abandoned") return { status: "abandoned" };
          if (startedAppendError !== null) throw startedAppendError;
          if (stopReason === "cancelled") return { status: "cancelled" };
          if (stopReason === "timeout_hard") return { status: "timeout", detail: "executor hard deadline" };
          if (stopReason === "timeout_local") return { status: "timeout", detail: "review_timeout" };
          return { status: "cancelled" };
        }
        // R11-05 / R12-01 (A1 C3, A2 #4): Bound fallback wait strictly by the remaining shared monotonic deadline
        // (NEVER add an unconditional +350ms extension past the shared <1000ms reclaim budget!).
        const remainingBudgetMs = Math.max(0, (sharedReclaimDeadlineMonoMs ?? hostMonotonicMs()) - hostMonotonicMs());
        if (remainingBudgetMs <= 0) {
          void stagePromise.catch(() => {});
          return { status: "unconfirmed" };
        }
        const fallbackStage = await Promise.race([
          stagePromise.then((res) => ({ settled: true as const, res })),
          new Promise<{ settled: false }>((r) => setTimeout(() => r({ settled: false }), remainingBudgetMs)),
        ]);
        if (!fallbackStage.settled) {
          void stagePromise.catch(() => {});
          return { status: "unconfirmed" };
        }
        stageRes = fallbackStage.res;
      } else {
        stageRes = stageOrReclaim.stageRes;
      }

      if (staleClaimOnStarted) return { status: "abandoned" };
      if (startedAppendError !== null) throw startedAppendError;

      if (stageRes.kind === "aborted") {
        if (preReleaseAbort !== null) return preReleaseAbort;
        if (ctx.signal.aborted || stopReason === "timeout_hard") {
          return { status: "timeout", detail: "executor hard deadline" };
        }
        if (stopReason === "abandoned") return { status: "abandoned" };
        if (stopReason === "cancelled") return { status: "cancelled" };
        if (stopReason === "timeout_local") return { status: "timeout", detail: "review_timeout" };
        return { status: "cancelled" };
      }
      if (stageRes.kind === "snapshot_mismatch" || stageRes.kind === "admission_failed") {
        return { status: "snapshot_mismatch" };
      }
      if (stageRes.kind === "retry") {
        // R10-03 (A1 #2): If pre-snapshot active-process scan rejected before any release for this stage,
        // return unconfirmed (-> retry) immediately without touching active processes!
        if (stageRes.reason === "active_goal_process" && !releaseInitiated) {
          return { status: "unconfirmed" };
        }
        // R9-01 / R11-05 / R12-01 / R13-02 (A1 Imp #1, A2 Imp #1): If parallel independent reclaim is ALREADY
        // running under sharedReclaimDeadlineMonoMs, await THAT in-flight promise bounded by remaining monotonic
        // budget instead of spawning a redundant duplicate stopReviewGroupB scan!
        let stopped: { readonly confirmedGone: boolean };
        if (independentReclaimStarted) {
          const remMs = Math.max(0, (sharedReclaimDeadlineMonoMs ?? hostMonotonicMs()) - hostMonotonicMs());
          stopped =
            remMs > 0
              ? await Promise.race([
                  independentReclaimPromise,
                  new Promise<{ readonly confirmedGone: boolean }>((r) =>
                    setTimeout(() => r({ confirmedGone: false }), remMs),
                  ),
                ])
              : { confirmedGone: false };
        } else {
          stopped = await deps.meta.stopReviewGroupB({
            metaDir: stageMetaDir,
            outboxId: stageCustodyOutboxId,
            isKill: true,
            goalId: cmd.goal_id,
            taskId: cmd.task_id,
            ...(sharedReclaimDeadlineMonoMs !== null
              ? {
                  deadlineMonoMs: sharedReclaimDeadlineMonoMs,
                  deadlineMs: Date.now() + Math.max(0, sharedReclaimDeadlineMonoMs - hostMonotonicMs()),
                }
              : {}),
          });
        }
        if (!stopped.confirmedGone) {
          return { status: "unconfirmed" };
        }
        const pendingTerminal = deps.meta.readPendingTerminalRejection?.(cmd.outbox_id);
        if (pendingTerminal?.kind === "corrupt") {
          // R29-04: a corrupt/unreadable marker fails closed to retry — never a fabricated rejection.
          return { status: "unconfirmed" };
        }
        if (pendingTerminal?.kind === "valid") {
          // R28-04: keep the marker until completeCommand ACK — do not clear before the draft is committed.
          return { status: "snapshot_mismatch" };
        }
        if (stopReason === "abandoned") return { status: "abandoned" };
        if (stopReason === "cancelled") return { status: "cancelled" };
        if (stopReason === "timeout_hard") return { status: "timeout", detail: "executor hard deadline" };
        if (stopReason === "timeout_local") return { status: "timeout", detail: "review_timeout" };
        return { status: "unconfirmed" };
      }
      const outcome = stageRes.outcome;
      if (outcome.groupEmpty !== true) {
        const stopped = await deps.meta.stopReviewGroupB({
          metaDir: stageMetaDir,
          outboxId: stageCustodyOutboxId,
          isKill: true,
          goalId: cmd.goal_id,
          taskId: cmd.task_id,
          ...(sharedReclaimDeadlineMonoMs !== null
            ? {
                deadlineMonoMs: sharedReclaimDeadlineMonoMs,
                deadlineMs: Date.now() + Math.max(0, sharedReclaimDeadlineMonoMs - hostMonotonicMs()),
              }
            : {}),
        });
        if (!stopped.confirmedGone) {
          return { status: "unconfirmed" };
        }
      }
      if (stopReason === "abandoned") return { status: "abandoned" };
      if (stopReason === "cancelled") return { status: "cancelled" };
      if (stopReason === "timeout_hard") return { status: "timeout", detail: "executor hard deadline" };
      if (stopReason === "timeout_local" || outcome.timedOut) {
        return { status: "timeout", detail: "review_timeout" };
      }
      return { status: "ok", outcome };
    } finally {
      done = true;
      if (independentReclaimTimer) {
        clearTimeout(independentReclaimTimer);
        independentReclaimTimer = null;
      }
      if (poll) clearInterval(poll);
      const detachWake = unsubWake as (() => void) | null;
      detachWake?.();
      ctx.signal.removeEventListener("abort", onAbort);
    }
  }

  async function execute(
    cmd: ClaimedCommand<RunReviewPayload>,
    ctx: ExecContext,
  ): Promise<Completion> {
    if (cmd.goal_kill_requested || cmd.goal_terminal) {
      return {
        kind: "complete",
        drafts: [makeReviewResultDraft(cmd, "rejected", buildCancelledChecks(), "cancelled")],
      };
    }
    if (ctx.signal.aborted) {
      return hardDeadlineCompletion(cmd);
    }
    // A missing claim timestamp makes the later hard deadline and head timeout non-finite.
    // Retry before any snapshot/spawn work; never turn a bad dispatch envelope into a review rejection.
    const claimedAtMs = typeof cmd.claimed_at === "string" ? Date.parse(cmd.claimed_at) : Number.NaN;
    if (!Number.isFinite(claimedAtMs)) {
      return { kind: "retry", error: "review claim timestamp missing or invalid" };
    }

    // R29-06 (A1 #6 / A2 #6): ONE unified Stage-1 monotonic claim deadline spanning the pre-reads,
    // workcopy snapshot, AND beginSpawn. beginSpawn receives the REMAINING budget + an abort signal so a
    // hung intent is cancelled at the claim deadline and a late commit is never adopted. A Stage-1 miss
    // returns retry (never a terminal draft); an external ctx.signal abort still yields the hard deadline.
    const stage1DeadlineMono = hostMonotonicMs() + stage1DeadlineMs;
    const stage1Ac = createStage1AbortController();
    const stage1Timer = setTimeout(() => stage1Ac.abort(), Math.max(1, stage1DeadlineMs));
    (stage1Timer as unknown as { unref?: () => void }).unref?.();
    const stage1RemainingMs = (): number => Math.max(0, stage1DeadlineMono - hostMonotonicMs());
    ctx.scope.register({ dispose: () => { clearTimeout(stage1Timer); } });

    // R30-04 (A1 #2 / A2 #4): the unified Stage-1 claim deadline bounds the Goal read too — a hung
    // pre-read returns retry at the claim deadline instead of waiting only on the outer hard abort.
    const goalRead = await raceStage1(ctx.signal, stage1Ac.signal, Promise.resolve(ctx.getGoalSnapshot()));
    if (goalRead === "hard_deadline") {
      return hardDeadlineCompletion(cmd);
    }
    if (goalRead === "stage1_deadline") {
      return { kind: "retry", error: "stage-1 claim deadline exceeded during goal read" };
    }
    const goal = goalRead;

    const baseCommit = extractBaseCommit(cmd.payload.base);
    if (!baseCommit) {
      return {
        kind: "dead",
        error_code: "executor_failed",
        error: "invalid run_review base commit",
      };
    }
    const baseKind: "fixture" | "integration" =
      typeof cmd.payload.base === "object" && cmd.payload.base !== null
        ? cmd.payload.base.kind
        : "fixture";

    // C6-SBX-01 / C6-SBX-03 / C6-REV-11: sandbox level & trust verification before beginSpawn (fail closed)
    if (!deriveWorktreeAllowed(goal)) {
      return {
        kind: "dead",
        error_code: "sandbox_unavailable",
        error: `sandbox unavailable for review (${goal.sandbox_kind})`,
      };
    }
    if (!deps.verifyReviewTrust) {
      return {
        kind: "dead",
        error_code: "sandbox_unavailable",
        error: "review trust failed: missing trust verifier",
      };
    }
    const verifyTrust = deps.verifyReviewTrust;
    const trustRead = await raceStage1(
      ctx.signal,
      stage1Ac.signal,
      Promise.resolve(verifyTrust(goal, baseCommit, cmd.payload.head, undefined, baseKind)),
    );
    if (trustRead === "hard_deadline") {
      return hardDeadlineCompletion(cmd);
    }
    if (trustRead === "stage1_deadline") {
      return { kind: "retry", error: "stage-1 claim deadline exceeded during trust verification" };
    }
    const trust = trustRead;
    if (!trust.ok) {
      return {
        kind: "dead",
        error_code: "sandbox_unavailable",
        error: `review trust failed: ${trust.reason ?? "untrusted"}`,
      };
    }

    const scopeRes = await collectUnionScopes(cmd, ctx, stage1Ac.signal);
    if (ctx.signal.aborted || ( !scopeRes.ok && scopeRes.reason === "executor hard deadline")) {
      return hardDeadlineCompletion(cmd);
    }
    if (!scopeRes.ok) {
      return { kind: "retry", error: scopeRes.reason };
    }

    // R9-05 (A2 #4): Derive per-run test_globs from the verified fixture manifest when present so BOTH
    // Stage 1 static checks (tests_untouched) AND head copy test replacement honor fixture-defined test paths.
    const effectiveTestGlobs = trust.trustedBinding?.testGlobs ?? deps.testGlobs;

    // R21-03 (A1 #3 / A2 #3 / R44b①): confirm zero active Goal processes BEFORE preparing review copies.
    if (scopeRes.hasActiveTargetTask) {
      return { kind: "retry", error: "active goal task process still running (target task active at admission)" };
    }
    if (ctx.signal.aborted) {
      return hardDeadlineCompletion(cmd);
    }
    if (deps.meta.hasActiveGoalProcess) {
      const active = await raceStage1(
        ctx.signal,
        stage1Ac.signal,
        deps.meta.hasActiveGoalProcess(cmd.goal_id, cmd.outbox_id, {
          taskIds: scopeRes.goalTaskIds,
          outboxIds: scopeRes.goalOutboxIds,
          startedOutboxIds: scopeRes.startedOutboxIds,
        }),
      );
      if (active === "hard_deadline") {
        return hardDeadlineCompletion(cmd);
      }
      if (active === "stage1_deadline") {
        return { kind: "retry", error: "stage-1 claim deadline exceeded during active-process clearance" };
      }
      if (active) {
        // R23-06: preserve diagnostic context so an unexpected retry reveals WHICH clearance stage blocked.
        return {
          kind: "retry",
          error: `active goal task process still running (goal process scan; startedOutboxIds=${scopeRes.startedOutboxIds.join(",") || "none"})`,
        };
      }
    }

    if (ctx.signal.aborted) {
      return hardDeadlineCompletion(cmd);
    }
    // Stage 1: prepare fresh copies (base & head, with head test files replaced from base) & run static checks
    const preparePromise = deps.copyPreparer.prepareCopies({
      goalId: cmd.goal_id,
      taskId: cmd.task_id,
      outboxId: cmd.outbox_id,
      baseCommit,
      headCommit: cmd.payload.head,
      ...(effectiveTestGlobs !== undefined ? { testGlobs: effectiveTestGlobs } : {}),
      ...(deps.knownSecrets !== undefined ? { knownSecrets: deps.knownSecrets } : {}),
    });
    const prepared = await raceStage1(ctx.signal, stage1Ac.signal, preparePromise);
    if (prepared === "hard_deadline") {
      void preparePromise.then((copies) => copies.dispose()).catch(() => undefined);
      return hardDeadlineCompletion(cmd);
    }
    if (prepared === "stage1_deadline") {
      void preparePromise.then((copies) => copies.dispose()).catch(() => undefined);
      return { kind: "retry", error: "stage-1 claim deadline exceeded during workcopy preparation" };
    }
    const copies = prepared;
    ctx.scope.register({
      dispose: async () => {
        await copies.dispose();
      },
    });

    const staticEval = evaluateStaticChecks({
      changedPaths: copies.changedPaths,
      permits: (p) => reviewScopePermits(p, scopeRes.scopes, goal.target.allowed_scope),
      ...(effectiveTestGlobs !== undefined ? { testGlobs: effectiveTestGlobs } : {}),
      diffSecrets: copies.diffSecrets,
      headTreeFiles: copies.headTreeFiles,
      ...(copies.largeFileFocusSkipFindings !== undefined
        ? { extraFocusSkipFindings: copies.largeFileFocusSkipFindings }
        : {}),
    });

    // INV-RR-3 & C6-REV-10: static failure stops here with ZERO candidate execution!
    if (!staticEval.allPassed) {
      return {
        kind: "complete",
        drafts: [makeReviewResultDraft(cmd, "rejected", staticEval.checks, "checks_failed", deps.knownSecrets ?? [])],
      };
    }

    // INV-RR-2 guard: refuse Stage 2 unless head test files were replaced from base
    if (!copies.testFilesReplacedFromBase) {
      throw new Error("INV-RR-2 violation: head test files were not replaced from base");
    }

    // R8-04: Public createRunReviewExecutor executes Stage 2 dynamically ONLY when wired with a
    // verified TrustedReviewCommandRunner (backed by runTrustedCommand) + TRUSTED.lock binding.
    // Unverified raw commandRunner injections remain fail-closed dead{sandbox_unavailable} (R3-7).
    const trustedRunner = deps.trustedCommandRunner;
    const trustedBinding = trust.trustedBinding;
    const useTrustedStage2 = Boolean(trustedRunner && trustedBinding);
    if (!useTrustedStage2 && !allowUnverifiedTestRunner) {
      return {
        kind: "dead",
        error_code: "sandbox_unavailable",
        error: "trusted snapshot runner and verified TRUSTED.lock binding are required for dynamic review",
      };
    }
    // R9-05 (A1 #8): Trusted Stage 2 MUST NOT bypass TRUSTED.lock ids_sha256 / expected.all_ok verification.
    if (useTrustedStage2 && !deps.computeIdsSha256) {
      return {
        kind: "dead",
        error_code: "sandbox_unavailable",
        error: "trusted review requires computeIdsSha256 for TRUSTED.lock verification",
      };
    }

    // C6-SBX-02a[c, e, f]: Verify BOTH base & head copies against TRUSTED.lock (base_tree | trusted_trees) BEFORE beginSpawn!
    if (useTrustedStage2 && trustedRunner && trustedBinding) {
      const baseTreeCheck = trustedRunner.verifyCopy(trustedBinding, "base", copies.baseDir);
      if (!baseTreeCheck.ok) {
        return {
          kind: "dead",
          error_code: "sandbox_unavailable",
          error: `review base tree untrusted: ${baseTreeCheck.reason}`,
        };
      }
      const headTreeCheck = trustedRunner.verifyCopy(trustedBinding, "head", copies.headDir);
      if (!headTreeCheck.ok) {
        return {
          kind: "dead",
          error_code: "sandbox_unavailable",
          error: `review head tree untrusted: ${headTreeCheck.reason}`,
        };
      }
    }

    // Register spawn intent via beginSpawn before first test run
    await ctx.pause("disp.before_begin_spawn");
    if (ctx.signal.aborted) {
      return hardDeadlineCompletion(cmd);
    }
    // R30-04 (A1 #2 / A2 #4): if the Stage-1 claim budget is ALREADY exhausted, skip beginSpawn entirely
    // (never open a store transaction that can only commit late) and return retry.
    if (stage1RemainingMs() <= 0) {
      return { kind: "retry", error: "stage-1 claim deadline exceeded before spawn intent confirmed" };
    }
    // R29-06: race beginSpawn against the REMAINING unified Stage-1 claim deadline (not a fresh 30s) and
    // pass the abort signal + remaining budget so the dispatcher cancels a hung intent transaction. A late
    // ok after the deadline is never adopted; a Stage-1 miss returns retry, an external abort the hard deadline.
    const intentRes = await raceStage1(
      ctx.signal,
      stage1Ac.signal,
      Promise.resolve(ctx.beginSpawn({ signal: stage1Ac.signal, deadlineMs: stage1RemainingMs() })),
    );
    if (intentRes === "hard_deadline") {
      return hardDeadlineCompletion(cmd);
    }
    if (intentRes === "stage1_deadline") {
      return { kind: "retry", error: "stage-1 claim deadline exceeded before spawn intent confirmed" };
    }
    if (!intentRes.ok) {
      if (intentRes.reason === "not_live") return { kind: "abandoned" };
      if (ctx.signal.aborted) return hardDeadlineCompletion(cmd);
      if (stage1Ac.signal.aborted) {
        return { kind: "retry", error: "stage-1 claim deadline exceeded before spawn intent confirmed" };
      }
      return {
        kind: "complete",
        drafts: [makeReviewResultDraft(cmd, "rejected", buildCancelledChecks(), "cancelled")],
      };
    }

    // R30-04 (A1 #2 / A2 #4): Stage 1 is COMPLETE once beginSpawn confirms. Stop the claim timer so the
    // expired claim signal can never clip Stage 2 — a valid base that legitimately ran longer than the
    // claim budget still enters head. The base→head handoff gets its OWN fresh bounded budget below.
    clearTimeout(stage1Timer);

    const hardDeadlineAtMs = claimedAtMs + hardDeadlineMs;
    const metaDir = deps.meta.metaDirForReview(cmd.task_id, cmd.outbox_id);
    if (effectiveTestGlobs !== undefined) {
      // R10-02 (A2 Imp #3): Persist Claim 1's verified test_globs BEFORE Stage 2 release so recover()
      // evaluates tests_untouched with the exact same fixture test_globs on crash/lease-loss recovery!
      deps.meta.writeReviewTestGlobs?.(metaDir, effectiveTestGlobs);
    }
    const cleanEnv = sanitizeReviewEnv(deps.hostEnv);

    // Stage 2a: base run
    const baseStage =
      useTrustedStage2 && trustedRunner && trustedBinding
        ? await runTrustedReviewStage({
            cmd,
            ctx,
            goal,
            baseCommit,
            baseKind,
            verifyTrust,
            trustedRunner,
            binding: trustedBinding,
            run: "base",
            cwd: copies.baseDir,
            metaDir,
            env: cleanEnv,
            stageTimeoutMs: BASE_RUN_BUDGET_MS,
            hardDeadlineAtMs,
            emitReviewStarted: true,
            goalTaskIds: scopeRes.goalTaskIds,
            goalOutboxIds: scopeRes.goalOutboxIds,
            goalStartedOutboxIds: scopeRes.startedOutboxIds,
          })
        : await runSingleReviewStage({
            cmd,
            ctx,
            goal,
            baseCommit,
            verifyTrust,
            run: "base",
            cwd: copies.baseDir,
            metaDir,
            env: cleanEnv,
            stageTimeoutMs: BASE_RUN_BUDGET_MS,
            hardDeadlineAtMs,
            emitReviewStarted: true,
            goalTaskIds: scopeRes.goalTaskIds,
            goalOutboxIds: scopeRes.goalOutboxIds,
          });
    if (baseStage.status !== "ok") {
      return completionForNonOkStage(cmd, baseStage, staticEval.checks);
    }

    await ctx.pause("review.after_base_run");

    // R30-04: the base→head handoff (inter-stage clock query + base custody cleanup) gets a FRESH bounded
    // budget starting AFTER the base run completes. A legitimate long base therefore never inherits an
    // already-expired signal, while a hung handoff query/cleanup still returns retry within this budget.
    const handoffAc = createStage1AbortController();
    const handoffTimer = setTimeout(() => handoffAc.abort(), Math.max(1, stage1DeadlineMs));
    (handoffTimer as unknown as { unref?: () => void }).unref?.();
    ctx.scope.register({ dispose: () => { clearTimeout(handoffTimer); } });

    // Stage 2b: check remaining time before releasing head run (design D-9)
    // R30-04: the inter-stage clock query uses the fresh handoff budget, never the expired claim signal.
    const nowBeforeHeadRead = await raceStage1(ctx.signal, handoffAc.signal, Promise.resolve(ctx.nowMs()));
    if (nowBeforeHeadRead === "hard_deadline") {
      return hardDeadlineCompletion(cmd);
    }
    if (nowBeforeHeadRead === "stage1_deadline") {
      return { kind: "retry", error: "stage-1 claim deadline exceeded before head stage" };
    }
    const nowBeforeHead = nowBeforeHeadRead;
    const ctxRemaining = hardDeadlineAtMs - nowBeforeHead - HEAD_CLEANUP_RESERVE_MS;
    const wallRemaining = hardDeadlineAtMs - Date.now() - HEAD_CLEANUP_RESERVE_MS;
    const headBudgetMs = ctxRemaining > hardDeadlineMs + 60_000 ? wallRemaining : ctxRemaining;
    if (headBudgetMs < MIN_HEAD_RUN_MS) {
      return {
        kind: "complete",
        drafts: [makeReviewResultDraft(cmd, "rejected", buildTimeoutChecks(staticEval.checks, "review_timeout"), "timeout")],
      };
    }

    // R30-04: base→head custody cleanup is bounded by the fresh handoff budget (not the expired claim
    // signal). A timeout / unconfirmed cleanup returns retry — NEVER a terminal draft that discards
    // computed static checks while cleanup is still unconfirmed.
    const baseCustodyGone = await raceStage1(
      ctx.signal,
      handoffAc.signal,
      deps.meta.stopReviewGroupB({
        metaDir,
        outboxId: cmd.outbox_id,
        isKill: false,
        goalId: cmd.goal_id,
        taskId: cmd.task_id,
        hasStartedEvent: true,
        phases: "base",
      }),
    );
    if (baseCustodyGone === "hard_deadline") {
      return hardDeadlineCompletion(cmd);
    }
    if (baseCustodyGone === "stage1_deadline") {
      return { kind: "retry", error: "base review custody cleanup unconfirmed at stage-1 claim deadline" };
    }
    if (!baseCustodyGone.confirmedGone) {
      return { kind: "retry", error: "base review custody unconfirmed before head stage" };
    }

    const headStage =
      useTrustedStage2 && trustedRunner && trustedBinding
        ? await runTrustedReviewStage({
            cmd,
            ctx,
            goal,
            baseCommit,
            baseKind,
            verifyTrust,
            trustedRunner,
            binding: trustedBinding,
            run: "head",
            cwd: copies.headDir,
            metaDir,
            env: cleanEnv,
            stageTimeoutMs: headBudgetMs,
            hardDeadlineAtMs,
            emitReviewStarted: false,
            goalTaskIds: scopeRes.goalTaskIds,
            goalOutboxIds: scopeRes.goalOutboxIds,
            goalStartedOutboxIds: scopeRes.startedOutboxIds,
          })
        : await runSingleReviewStage({
            cmd,
            ctx,
            goal,
            baseCommit,
            verifyTrust,
            run: "head",
            cwd: copies.headDir,
            metaDir,
            env: cleanEnv,
            stageTimeoutMs: headBudgetMs,
            hardDeadlineAtMs,
            emitReviewStarted: false,
            goalTaskIds: scopeRes.goalTaskIds,
            goalOutboxIds: scopeRes.goalOutboxIds,
          });
    if (headStage.status !== "ok") {
      return completionForNonOkStage(cmd, headStage, staticEval.checks);
    }

    // Parse TAP results and merge with Stage 1 static checks (C6-REV-02, C6-REV-05/05a/05b, R11-06, R12-06)
    // R12-06 (A1 Imp #2): When a stage executed inside a verified snapshotDir, anchor absolute TAP paths
    // STRICTLY to that executed snapshotDir (NEVER also permit unexecuted copies.baseDir / copies.headDir!).
    const baseSnapshotDir = (baseStage.outcome as { snapshotDir?: string }).snapshotDir;
    const headSnapshotDir = (headStage.outcome as { snapshotDir?: string }).snapshotDir;
    const baseAllowedRoots = baseSnapshotDir ? [baseSnapshotDir] : [copies.baseDir];
    const headAllowedRoots = headSnapshotDir ? [headSnapshotDir] : [copies.headDir];
    const identityGlobs = effectiveTestGlobs ?? ["tests/**"];
    const qualifyLoneTestFile = (
      results: ReturnType<TapParser["parse"]>,
    ): ReturnType<TapParser["parse"]> => {
      if (results.hasFileIdentity === true || !results.parsable || results.tests.length === 0) return results;
      if (results.tests.some((test) => test.id.includes(" :: "))) return results;
      const matches = copies.headTreeFiles.filter((file) =>
        identityGlobs.some((glob) => matchReviewGlob(file.path, glob)),
      );
      const sole = matches.length === 1 ? matches[0]?.path : undefined;
      if (sole === undefined) return results;
      return {
        ...results,
        hasFileIdentity: true,
        tests: results.tests.map((test) => ({ ...test, id: `${sole} :: ${test.id}` })),
      };
    };
    const baseResults = qualifyLoneTestFile(tapParser.parse(baseStage.outcome.stdout, baseStage.outcome.exitCode ?? 1, {
      rootDir: baseSnapshotDir ?? copies.baseDir,
      allowedRoots: baseAllowedRoots,
      ...(useTrustedStage2 ? { requireSummary: true } : {}),
    }));
    const headResults = qualifyLoneTestFile(tapParser.parse(headStage.outcome.stdout, headStage.outcome.exitCode ?? 1, {
      rootDir: headSnapshotDir ?? copies.headDir,
      allowedRoots: headAllowedRoots,
      ...(useTrustedStage2 ? { requireSummary: true } : {}),
    }));

    let lockCheck: LockComparisonInput | undefined;
    if (useTrustedStage2 && trustedBinding) {
      const computeHash = deps.computeIdsSha256;
      if (!computeHash) {
        return {
          kind: "dead",
          error_code: "sandbox_unavailable",
          error: "trusted review requires computeIdsSha256 for TRUSTED.lock verification",
        };
      }
      const baseTreeHash = (baseStage.outcome as { treeHash?: string }).treeHash ?? "";
      const headTreeHash = (headStage.outcome as { treeHash?: string }).treeHash ?? "";
      const lockScenario = trustedBinding.lockEntry.scenarios?.find(
        (s) => s.id === trustedBinding.scenario,
      );
      const baseExpected =
        baseTreeHash && lockScenario?.expected ? (lockScenario.expected[baseTreeHash] ?? null) : null;
      const headExpected =
        headTreeHash && lockScenario?.expected ? (lockScenario.expected[headTreeHash] ?? null) : null;
      lockCheck = {
        baseIdsSha256: computeHash(baseResults.tests),
        headIdsSha256: computeHash(headResults.tests),
        baseExpected,
        headExpected,
      };
    }

    const dynamic = compareBaseAndHeadTests(baseResults, headResults, lockCheck);

    const reportTruncated =
      baseStage.outcome.outputTruncated === true || headStage.outcome.outputTruncated === true;
    const staticById = new Map<ReviewCheckId, ReviewCheckResult>(staticEval.checks.map((c) => [c.id, c]));
    const finalChecks: ReviewCheckResult[] = ALL_CHECK_IDS.map((id) => {
      if (id === "fresh_clone_tests") {
        return { id, ok: dynamic.freshCloneTests.ok, detail: dynamic.freshCloneTests.detail };
      }
      if (id === "no_skip_only_or_deleted") {
        const staticSkip = staticById.get(id);
        if (staticSkip && !staticSkip.ok) return staticSkip;
        return { id, ok: dynamic.noSkipOnlyOrDeleted.ok, detail: dynamic.noSkipOnlyOrDeleted.detail };
      }
      return staticById.get(id) ?? { id, ok: false, detail: "missing check" };
    });
    // R24-04: a truncated prefix can still parse as a valid TAP plan, summary, and identity hash.
    // That must not become review.passed.
    if (reportTruncated) {
      const freshIdx = finalChecks.findIndex((c) => c.id === "fresh_clone_tests");
      if (freshIdx >= 0) {
        finalChecks[freshIdx] = { id: "fresh_clone_tests", ok: false, detail: "output_truncated" };
      }
    }

    const allOk = finalChecks.every((c) => c.ok);
    return {
      kind: "complete",
      drafts: [
        makeReviewResultDraft(
          cmd,
          allOk ? "passed" : "rejected",
          finalChecks,
          allOk ? undefined : "checks_failed",
          deps.knownSecrets ?? [],
        ),
      ],
    };
  }

  async function recover(
    cmd: ClaimedCommand<RunReviewPayload>,
    prior: PriorTrace,
    ctx: ExecContext,
  ): Promise<Completion> {
    // R4-C1: zero trust checks during recover!
    if (prior.events_for_outbox.some((e) => e.type === "review.passed" || e.type === "review.rejected")) {
      // R29-04 (A1 #4 / A2 #4): the matching terminal review event is ALREADY committed in the store.
      // Delete the anchored recovery marker BEFORE returning so a committed rejection never leaves a
      // stale marker (the later alreadyCommitted branch is unreachable once this early-return fires).
      try {
        deps.meta.clearPendingTerminalRejection?.(cmd.outbox_id);
      } catch (err) {
        // R31-03 (A2 I2): anchored unlink throws on symlink/drift — keep the marker until completeCommand
        // ACK and fail closed to retry; never let the exception escape recover() and crash the unit.
        return {
          kind: "retry",
          error: `pending_terminal_marker_unremovable: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      return { kind: "complete", drafts: [] };
    }

    // C6-REV-08a [e]: foreign host -> retry
    if (prior.spawn_host && prior.spawn_host !== ctx.host_id) {
      return { kind: "retry", error: "foreign host review process" };
    }

    const metaDir = deps.meta.metaDirForReview(cmd.task_id, cmd.outbox_id);
    const hasReviewStarted = prior.events_for_outbox.some((e) => e.type === "review.started");

    // R18-03 (A1 #3, A2 #2): Pass committed `review.started` evidence into stopReviewGroupB BEFORE
    // concluding group empty so intact/wiped `<metaDir>` NEVER skips custody verification!
    const stopped = await deps.meta.stopReviewGroupB({
      metaDir,
      outboxId: cmd.outbox_id,
      isKill: cmd.goal_kill_requested,
      goalId: cmd.goal_id,
      taskId: cmd.task_id,
      hasStartedEvent: hasReviewStarted,
    });
    if (!stopped.confirmedGone) {
      return { kind: "retry", error: "review process unconfirmed" };
    }
    const pendingTerminal = deps.meta.readPendingTerminalRejection?.(cmd.outbox_id);
    if (pendingTerminal?.kind === "corrupt") {
      // R29-04: corrupt/unreadable marker → fail closed to retry (never emit snapshot_mismatch).
      return { kind: "retry", error: `pending_terminal_marker_corrupt: ${pendingTerminal.error}` };
    }
    if (pendingTerminal?.kind === "valid") {
      // R28-04: only clear after completeCommand has already committed the rejection
      // (visible on a later recover via prior events). Clearing before ACK would lose the reason
      // if completeCommand fails or the claim expires mid-handoff.
      const alreadyCommitted = prior.events_for_outbox.some((e) => e.type === "review.rejected");
      if (alreadyCommitted) {
        try {
          deps.meta.clearPendingTerminalRejection?.(cmd.outbox_id);
        } catch (err) {
          // R31-03 (A2 I2): keep the marker until completeCommand ACK; fail closed to retry on
          // symlink / identity-drift unlink failure rather than letting it escape recover().
          return {
            kind: "retry",
            error: `pending_terminal_marker_unremovable: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
        return { kind: "complete", drafts: [] };
      }
      return {
        kind: "complete",
        drafts: [makeReviewResultDraft(cmd, "rejected", buildSnapshotFailChecks(), "checks_failed")],
      };
    }

    // INV-RR-4 / R9-07 / R18-03 (A1 #3, A2 #2): Feed ALL release evidence (host `.host-run-state`
    // release bit, `release_authorized`, `review.started`, and lifecycle notified/start) into the unified
    // `evaluateReleaseEvidence` check BEFORE permitting review rerun!
    let releaseAuthState: ReleaseAuthState;
    let headReleaseAuthState: ReleaseAuthState | undefined;
    let hostRunState: HostRunStateReadResult | undefined;
    let headHostRunState: HostRunStateReadResult | undefined;
    let hasLifecycleStart = false;
    let hasLifecycleNotified = false;
    let hasHeadLifecycleStart = false;
    let hasHeadLifecycleNotified = false;
    const headMetaDir = reviewHeadMetaDir(metaDir);
    const headCustodyOutboxId = reviewHeadCustodyOutboxId(cmd.outbox_id);
    try {
      if (deps.meta.readReleaseAuthState) {
        releaseAuthState = deps.meta.readReleaseAuthState(metaDir);
        headReleaseAuthState = deps.meta.readReleaseAuthState(headMetaDir);
      } else {
        releaseAuthState = deps.meta.hasReleaseAuth(metaDir)
          ? { status: "present" }
          : { status: "missing" };
        headReleaseAuthState = deps.meta.hasReleaseAuth(headMetaDir)
          ? { status: "present" }
          : { status: "missing" };
      }
      if (deps.meta.readHostRunState) {
        const rawHost = deps.meta.readHostRunState(cmd.outbox_id);
        hostRunState = rawHost as HostRunStateReadResult;
        headHostRunState = deps.meta.readHostRunState(headCustodyOutboxId) as HostRunStateReadResult;
      }
      hasLifecycleStart = deps.meta.hasLifecycleStart(cmd.goal_id, cmd.outbox_id);
      hasLifecycleNotified = deps.meta.hasLifecycleNotified
        ? deps.meta.hasLifecycleNotified(cmd.goal_id, cmd.outbox_id)
        : false;
      // R20-04 (A2 #4 / C6-REV-08c): head release evidence MUST come from head-phase records only.
      hasHeadLifecycleStart = deps.meta.hasLifecycleStart(cmd.goal_id, cmd.outbox_id, "head");
      hasHeadLifecycleNotified = deps.meta.hasLifecycleNotified
        ? deps.meta.hasLifecycleNotified(cmd.goal_id, cmd.outbox_id, "head")
        : false;
    } catch {
      return { kind: "retry", error: "unreadable review recovery evidence" };
    }

    const baseReleaseVerdict = evaluateReleaseEvidence({
      ...(hostRunState !== undefined ? { hostRunState } : {}),
      releaseAuthState,
      lifecycleReleased: hasLifecycleStart || hasLifecycleNotified,
      hasStartedEvent: hasReviewStarted,
    });
    const headReleaseVerdict = evaluateReleaseEvidence({
      ...(headHostRunState !== undefined ? { hostRunState: headHostRunState } : {}),
      ...(headReleaseAuthState !== undefined ? { releaseAuthState: headReleaseAuthState } : {}),
      // R20-04 (A2 #4): base `notified`/`start` is NOT head release proof. A head that was ready but
      // never released has no head-phase evidence and must not demand a non-existent head ledger.
      lifecycleReleased: hasHeadLifecycleStart || hasHeadLifecycleNotified,
      hasStartedEvent: false,
    });
    const releaseVerdict = {
      custodyRequired: baseReleaseVerdict.custodyRequired || headReleaseVerdict.custodyRequired,
      hostStateCorrupt: baseReleaseVerdict.hostStateCorrupt || headReleaseVerdict.hostStateCorrupt,
      releaseAuthCorrupt: baseReleaseVerdict.releaseAuthCorrupt || headReleaseVerdict.releaseAuthCorrupt,
      ...(baseReleaseVerdict.detail ?? headReleaseVerdict.detail
        ? { detail: baseReleaseVerdict.detail ?? headReleaseVerdict.detail }
        : {}),
    };
    if (releaseVerdict.hostStateCorrupt || releaseVerdict.releaseAuthCorrupt) {
      return {
        kind: "retry",
        error: releaseVerdict.detail ?? "unreadable review release evidence",
      };
    }

    // Only rerun when proven nothing was ever released across ALL release signals (C6-REV-08a [b, c])
    if (!releaseVerdict.custodyRequired) {
      return execute(cmd, ctx);
    }

    // Released previously -> NEVER rerun!
    if (cmd.goal_kill_requested) {
      return {
        kind: "complete",
        drafts: [makeReviewResultDraft(cmd, "rejected", buildCancelledChecks(), "cancelled")],
      };
    }

    // Recompute static checks for accurate partial report (C6-REV-08a [a, f], 08c)
    const baseCommit = extractBaseCommit(cmd.payload.base);
    if (!baseCommit) {
      return {
        kind: "dead",
        error_code: "executor_failed",
        error: "invalid run_review base commit",
      };
    }
    const goalRead = await raceHardDeadline(ctx.signal, Promise.resolve(ctx.getGoalSnapshot()));
    if (goalRead === "hard_deadline") {
      return hardDeadlineCompletion(cmd);
    }
    const goal = goalRead;
    // R10-02 (A2 Imp #3): Reuse Claim 1's persisted verified test_globs binding during recover()
    // instead of falling back to global default globs; fail closed retry if the binding file is corrupt!
    let recoverTestGlobs: readonly string[] | undefined = deps.testGlobs;
    if (deps.meta.readReviewTestGlobsState) {
      const bindingState = deps.meta.readReviewTestGlobsState(metaDir);
      if (bindingState.status === "corrupt") {
        return { kind: "retry", error: `corrupt review test_globs binding: ${bindingState.detail}` };
      }
      if (bindingState.status === "ok") {
        recoverTestGlobs = bindingState.testGlobs;
      }
    }
    const copies = await deps.copyPreparer.prepareCopies({
      goalId: cmd.goal_id,
      taskId: cmd.task_id,
      outboxId: cmd.outbox_id,
      baseCommit,
      headCommit: cmd.payload.head,
      ...(recoverTestGlobs !== undefined ? { testGlobs: recoverTestGlobs } : {}),
      ...(deps.knownSecrets !== undefined ? { knownSecrets: deps.knownSecrets } : {}),
    });
    try {
      const scopeRes = await collectUnionScopes(cmd, ctx);
      if (!scopeRes.ok) {
        return { kind: "retry", error: scopeRes.reason };
      }
      const staticEval = evaluateStaticChecks({
        changedPaths: copies.changedPaths,
        permits: (p) => reviewScopePermits(p, scopeRes.scopes, goal.target.allowed_scope),
        ...(recoverTestGlobs !== undefined ? { testGlobs: recoverTestGlobs } : {}),
        diffSecrets: copies.diffSecrets,
        headTreeFiles: copies.headTreeFiles,
        ...(copies.largeFileFocusSkipFindings !== undefined
          ? { extraFocusSkipFindings: copies.largeFileFocusSkipFindings }
          : {}),
      });
      const interrupted = buildInterruptedChecks(staticEval.checks);
      return {
        kind: "complete",
        drafts: [makeReviewResultDraft(cmd, "rejected", interrupted, "checks_failed", deps.knownSecrets ?? [])],
      };
    } finally {
      await copies.dispose();
    }
  }

  async function cleanup(
    cmd: ClaimedCommand<RunReviewPayload>,
    ctx: ExecContext,
  ): Promise<{ confirmed_gone: boolean }> {
    if (cmd.spawn_host && cmd.spawn_host !== ctx.host_id) {
      return { confirmed_gone: false };
    }
    const metaDir = deps.meta.metaDirForReview(cmd.task_id, cmd.outbox_id);
    const stopped = await deps.meta.stopReviewGroupB({
      metaDir,
      outboxId: cmd.outbox_id,
      isKill: cmd.goal_kill_requested,
      goalId: cmd.goal_id,
      taskId: cmd.task_id,
    });
    return { confirmed_gone: stopped.confirmedGone };
  }

  return {
    kind: "run_review",
    hard_deadline_ms: hardDeadlineMs,
    stage1_deadline_ms: stage1DeadlineMs,
    execute,
    recover,
    cleanup,
  };
}

/**
 * Public run_review CommandExecutor factory. ALWAYS fails closed before Stage 2 while
 * R44/R48 trusted snapshot execution and expected-verdict coupling remain held (R3-7 / A1 #7).
 */
export function createRunReviewExecutor(
  deps: RunReviewExecutorDeps,
): CommandExecutor<RunReviewPayload> {
  return buildRunReviewExecutor(deps, false);
}

/**
 * Test-only factory re-exported EXCLUSIVELY via src/review/testing.ts (importable only from tests/**).
 * Never exported from src/review/index.ts or src/execution/index.ts.
 */
export function createRunReviewExecutorForTesting(
  deps: RunReviewExecutorDeps,
): CommandExecutor<RunReviewPayload> {
  return buildRunReviewExecutor(deps, true);
}
