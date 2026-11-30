// Dispatcher decisions. C2, C6, and process signals are injected.
import { redact } from "../../shared-kernel/index.js";
import { EXECUTOR_HARD_DEADLINE_MS, type ExecutorKind } from "../ports/command-executor.js";
import { finishRefusedStart } from "./guards.js";

const LEASE_SLACK_MS = 30_000;
const KILL_GRACE_MS = 2_000;

export const LANE_POLL_MS = { normal: 1_000, stop: 100 } as const;
export const EXECUTOR_WAKE_MS = 250;

/** `CIMEDIC_TEST_TIME_SCALE` multiplies durations. Unset, non-finite, and non-positive scales stay at the base. */
export function scaleDuration(baseMs: number, scale?: number): number {
  if (scale === undefined || !Number.isFinite(scale) || scale <= 0) return baseMs;
  return Math.max(1, Math.round(baseMs * scale));
}

export function createDispatcherLoops(deps: {
  pollNormal(): void;
  pollStop(): void;
  onWake?: () => void;
  wakeIntervalMs?: number;
}): {
  tick(nowMs: number): void;
  doorbell(): void;
  stop(): void;
} {
  let lastNormal: number | undefined;
  let lastStop: number | undefined;
  let lastWake: number | undefined;
  let stopped = false;
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  const wakeEvery = deps.wakeIntervalMs ?? EXECUTOR_WAKE_MS;
  const due = (last: number | undefined, nowMs: number, interval: number): boolean =>
    last === undefined || nowMs - last >= interval;
  const clearWakeTimer = (): void => {
    if (wakeTimer === undefined) return;
    globalThis.clearTimeout(wakeTimer);
    wakeTimer = undefined;
  };
  const runWake = (): void => {
    if (deps.onWake === undefined) return;
    try {
      deps.onWake();
    } catch {
      // One executor self-check must not skip the claim lanes.
    }
  };
  /**
   * R34-04: executor self-check has its own cadence. A 100 ms host tick only notices the
   * 250 ms threshold on the following boundary (~300 ms). The timer fires on the scaled
   * interval itself. Synthetic clocks (nowMs far from Date.now()) keep the tick gate.
   */
  const armSelfCheck = (): void => {
    if (stopped || deps.onWake === undefined || wakeTimer !== undefined) return;
    const fire = (): void => {
      wakeTimer = undefined;
      if (stopped) return;
      lastWake = Date.now();
      runWake();
      armSelfCheck();
    };
    wakeTimer = globalThis.setTimeout(fire, wakeEvery) as ReturnType<typeof setTimeout>;
    (wakeTimer as { unref?: () => void }).unref?.();
  };
  return {
    tick(nowMs) {
      if (stopped) return;
      if (due(lastStop, nowMs, LANE_POLL_MS.stop)) {
        deps.pollStop();
        lastStop = nowMs;
      }
      if (due(lastNormal, nowMs, LANE_POLL_MS.normal)) {
        deps.pollNormal();
        lastNormal = nowMs;
      }
      if (!deps.onWake || !due(lastWake, nowMs, wakeEvery)) return;
      const realClock = Math.abs(nowMs - Date.now()) < 5_000;
      if (realClock && wakeTimer !== undefined) return;
      runWake();
      lastWake = nowMs;
      if (realClock) armSelfCheck();
    },
    doorbell() {
      if (stopped) return;
      deps.pollStop();
      deps.pollNormal();
      runWake();
    },
    stop() {
      stopped = true;
      clearWakeTimer();
    },
  };
}

export function laneLimits(maxWorkers: number): { normal: number; stop: number } {
  return { normal: maxWorkers + 2, stop: Math.max(4, 2 * maxWorkers) };
}

export function leaseTtlMs(kind: ExecutorKind, scale?: number): number {
  return scaleDuration(EXECUTOR_HARD_DEADLINE_MS[kind], scale) + scaleDuration(LEASE_SLACK_MS, scale);
}

export function admitCommand(input: {
  kind: ExecutorKind;
  runningNormal: number;
  runningStop: number;
  maxWorkers: number;
}): { admitted: boolean; lane: "normal" | "stop" } {
  const limits = laneLimits(input.maxWorkers);
  if (input.kind === "stop_worker") {
    return { admitted: input.runningStop < limits.stop, lane: "stop" };
  }
  return { admitted: input.runningNormal < limits.normal, lane: "normal" };
}

export function claimEntry(attempts: number): "execute" | "recover" {
  return attempts === 1 ? "execute" : "recover";
}

/** Normal kinds use `min(30s, 1s × 2^(attempts−1)) × U(0.5, 1.5)`. `stop_worker` stays at 200 ms. */
export function retryDelayMs(kind: ExecutorKind, attempts: number, unitRandom: number): number {
  if (kind === "stop_worker") return 200;
  const base = Math.min(30_000, 1_000 * 2 ** (attempts - 1));
  return base * (0.5 + unitRandom);
}

const REVIEW_CHECK_IDS = [
  "fresh_clone_tests",
  "scope",
  "tests_untouched",
  "no_new_deps",
  "no_ci_or_lockfile_change",
  "no_skip_only_or_deleted",
  "no_secrets_in_diff",
] as const;

function reviewRejected(outcome: "cancelled" | "timeout" | "checks_failed", freshDetail: string): {
  type: "review.rejected";
  outcome: "cancelled" | "timeout" | "checks_failed";
  failed: string[];
  checks: Array<{ id: string; ok: false; detail: string }>;
} {
  const pending = outcome === "checks_failed" ? "not run (checks_failed)" : `not run (${outcome})`;
  return {
    type: "review.rejected",
    outcome,
    failed: [...REVIEW_CHECK_IDS],
    checks: REVIEW_CHECK_IDS.map((id) => ({
      id,
      ok: false as const,
      detail: id === "fresh_clone_tests" ? freshDetail : pending,
    })),
  };
}

export interface ReleaseView {
  kind: "start_worker" | "run_review";
  alreadyReleased: boolean;
  killRequested: boolean;
  terminal: boolean;
  stopRequested: boolean;
  budgetExhausted: boolean;
  live: boolean;
}

export function planRelease(view: ReleaseView):
  | { release: true }
  | { release: false; write: false }
  | { release: false; event: { type: "worker.exited"; reason: "cancelled" | "killed" }; graceMs?: number }
  | { release: false; event: ReturnType<typeof reviewRejected> } {
  if (!view.live) return { release: false, write: false };
  const blocked = view.killRequested || view.terminal || view.stopRequested || view.budgetExhausted;
  if (view.alreadyReleased && (view.killRequested || view.stopRequested)) {
    if (view.kind === "run_review") {
      return { release: false, event: reviewRejected("cancelled", "cancelled by kill") };
    }
    return {
      release: false,
      event: { type: "worker.exited", reason: "killed" },
      graceMs: view.killRequested ? KILL_GRACE_MS : 5_000,
    };
  }
  if (!blocked) return { release: true };
  if (view.kind === "run_review") {
    return { release: false, event: reviewRejected("cancelled", "cancelled by kill") };
  }
  return { release: false, event: { type: "worker.exited", reason: "cancelled" } };
}

export interface RecoverView {
  kind: "start_worker" | "run_review";
  hostId: string;
  spawnHost: string | null;
  spawnIntentAt: string | null;
  confirmedGone: boolean;
  /** Facts from the reclaim. They do not withhold `worker.exited` once `confirmedGone` is true (C4-DSP-05a row 13). */
  launcherOnly: boolean;
  parentPipeHeld: boolean;
  releaseAuthorized: boolean;
  reviewStarted: boolean;
  lifecycleStarted: boolean;
  workerExited: boolean;
  killRequested: boolean;
}

export function planRecover(view: RecoverView):
  | { action: "execute" }
  | { action: "retry"; log: "recover.foreign_host"; spawn: false }
  | { action: "unconfirmed"; spawn: false }
  | { action: "complete"; spawn: false; event?: { type: "worker.exited"; reason: "crashed"; detail: string } | ReturnType<typeof reviewRejected> } {
  if (view.spawnHost !== null && view.spawnHost !== view.hostId) {
    return { action: "retry", log: "recover.foreign_host", spawn: false };
  }
  if (view.kind === "run_review" && view.spawnIntentAt !== null && !view.confirmedGone) {
    return { action: "unconfirmed", spawn: false };
  }
  const reviewReleased = view.releaseAuthorized || view.reviewStarted || view.lifecycleStarted;
  if (view.kind === "run_review" && reviewReleased) {
    if (!view.confirmedGone) return { action: "unconfirmed", spawn: false };
    const event = view.killRequested
      ? reviewRejected("cancelled", "cancelled by kill")
      : reviewRejected("checks_failed", "interrupted; not rerun");
    return { action: "complete", spawn: false, event };
  }
  if (view.kind === "start_worker" && view.spawnIntentAt !== null) {
    if (!view.confirmedGone) return { action: "unconfirmed", spawn: false };
    if (view.workerExited) return { action: "complete", spawn: false };
    return {
      action: "complete",
      spawn: false,
      event: { type: "worker.exited", reason: "crashed", detail: "dispatcher lost before completion" },
    };
  }
  return { action: "execute" };
}

export function deadlineCompletion(kind: ExecutorKind):
  | { signal: "aborted"; event: { type: "worker.exited"; reason: "timeout"; detail: string } }
  | { signal: "aborted"; event: ReturnType<typeof reviewRejected> }
  | { signal: "aborted"; event: null; retry_in_ms: 200 } {
  if (kind === "start_worker") {
    return {
      signal: "aborted",
      event: { type: "worker.exited", reason: "timeout", detail: "executor hard deadline" },
    };
  }
  if (kind === "run_review") return { signal: "aborted", event: reviewRejected("timeout", "executor hard deadline") };
  return { signal: "aborted", event: null, retry_in_ms: 200 };
}

export interface DeadlineSignal {
  aborted: boolean;
  abort(): void;
}

/** Arm the hard deadline. The command completes only after the signal aborts and cleanup confirms the process is gone. */
export function armDeadline(
  kind: ExecutorKind,
  deps: { schedule(delayMs: number, fire: () => void): () => void; confirmGone(): boolean; timeScale?: number },
): {
  signal: DeadlineSignal;
  cancel(): void;
  completion(): { pending: true } | ReturnType<typeof deadlineCompletion>;
} {
  const signal: DeadlineSignal = {
    aborted: false,
    abort() {
      signal.aborted = true;
    },
  };
  const plan = deadlineCompletion(kind);
  let fired = false;
  const stop = deps.schedule(scaleDuration(EXECUTOR_HARD_DEADLINE_MS[kind], deps.timeScale), () => {
    fired = true;
    signal.abort();
  });
  return {
    signal,
    cancel() {
      stop();
    },
    completion() {
      if (!fired || !signal.aborted) return { pending: true };
      if (kind !== "stop_worker" && !deps.confirmGone()) return { pending: true };
      return plan;
    },
  };
}

export interface FailureView {
  kind: "start_worker" | "run_review";
  begunSpawn: boolean;
  confirmedGone: boolean;
  workerStarted: boolean;
  errorCode?: string;
  /** Set when `spawn_intent_at` was persisted. A trace, together with `worker.started`, blocks the R39a rewrite. */
  spawnIntentAt?: string | null;
}

const tracelessExit = {
  type: "worker.exited" as const,
  reason: "crashed" as const,
  exit_code: null,
};

export function planFailure(view: FailureView):
  | { action: "dead"; error_code: string; storeWritesExit: false }
  | { action: "dead"; error_code: string; storeWritesExit: true; event: typeof tracelessExit }
  | { action: "retry"; retry_in_ms: 5000; log: "command.cleanup_unconfirmed" }
  | { action: "complete"; event: { type: "worker.exited"; reason: "crashed"; detail: "executor failed" } | ReturnType<typeof reviewRejected> } {
  if (view.begunSpawn) {
    if (!view.confirmedGone) return { action: "retry", retry_in_ms: 5_000, log: "command.cleanup_unconfirmed" };
    if (view.kind === "run_review") return { action: "complete", event: reviewRejected("checks_failed", "executor failed") };
    return { action: "complete", event: { type: "worker.exited", reason: "crashed", detail: "executor failed" } };
  }
  const code = view.errorCode ?? "executor_failed";
  const traced = view.workerStarted || (view.spawnIntentAt !== undefined && view.spawnIntentAt !== null);
  if (view.kind === "start_worker" && !traced) {
    return { action: "dead", error_code: code, storeWritesExit: true, event: tracelessExit };
  }
  return { action: "dead", error_code: code, storeWritesExit: false };
}

const QUOTED_ABSOLUTE_PATH = /(["'])\/(?:\\.|(?!\1)[^\n])*\1/g;
const UNQUOTED_ABSOLUTE_PATH = /(?:\/[^\s"'`\\]+)+/g;
const LEFTOVER_SLASH = /[^\s"'`]*\/[^\s"'`]*/g;
const PUBLIC_LINE_MAX = 200;

/** Redact the whole message and stack, scrub paths, then keep a short first line. */
export function scrubPublicFailure(text: string, known: readonly string[]): string {
  const redacted = redact(text, known).text;
  const scrubbed = redacted
    .replace(QUOTED_ABSOLUTE_PATH, "[path]")
    .replace(UNQUOTED_ABSOLUTE_PATH, "[path]")
    .replace(LEFTOVER_SLASH, "[path]");
  const line = scrubbed.split("\n")[0] ?? "";
  return line.length > PUBLIC_LINE_MAX ? line.slice(0, PUBLIC_LINE_MAX) : line;
}

export function publicExecutorFailure(
  error: { message: string; stack?: string },
  known: readonly string[],
): { error_code: "executor_failed"; last_error: string; log: string } {
  const stack = error.stack ?? "";
  const full = stack.length > 0 && !error.message.includes(stack) ? `${error.message}\n${stack}` : error.message;
  const lastError = scrubPublicFailure(full, known);
  return { error_code: "executor_failed", last_error: lastError, log: `command.dead ${lastError}` };
}

export interface LauncherIdentityRecord {
  launcher_pid: number;
  launcher_start: string;
  pgid_A: number;
  outbox_id: string;
}

export interface GroupAProcess {
  pid: number;
  start: string;
  pgid: number;
  argv: readonly string[];
}

const SUBSECOND = /\.\d+/;

function argvHasOutbox(argv: readonly string[], outboxId: string): boolean {
  if (outboxId.length === 0) return false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === `--outbox=${outboxId}`) return true;
    if (token === "--outbox" && argv[i + 1] === outboxId) return true;
  }
  return false;
}

/** R45b group A: signal only when pid, the raw sub-second start, pgid, and this claim's outbox all match. */
export function authorizeGroupASignal(input: {
  record: LauncherIdentityRecord | null;
  process: GroupAProcess | null;
  currentOutboxId?: string;
}): { signal: false; conclusion: "unconfirmed" } | { signal: true; pid: number; pgid: number } {
  const record = input.record;
  const live = input.process;
  if (!record || !live) return { signal: false, conclusion: "unconfirmed" };
  if (!Number.isInteger(record.launcher_pid) || live.pid !== record.launcher_pid) {
    return { signal: false, conclusion: "unconfirmed" };
  }
  if (!SUBSECOND.test(record.launcher_start) || record.launcher_start !== live.start) {
    return { signal: false, conclusion: "unconfirmed" };
  }
  if (!Number.isInteger(record.pgid_A) || live.pgid !== record.pgid_A) {
    return { signal: false, conclusion: "unconfirmed" };
  }
  if (input.currentOutboxId === undefined || record.outbox_id !== input.currentOutboxId) {
    return { signal: false, conclusion: "unconfirmed" };
  }
  if (!argvHasOutbox(live.argv, input.currentOutboxId)) return { signal: false, conclusion: "unconfirmed" };
  return { signal: true, pid: live.pid, pgid: live.pgid };
}

export interface StopAuthorization {
  outbox_id: string;
  claim_token: string;
}

export function planStop(input: {
  exception: "none" | "r22" | "r40";
  confirmedGone: boolean;
  /** Set only when this stop_worker claim has reached its hard deadline. */
  hardDeadlineReached?: boolean;
  /** Current stop_worker command id. It authorizes completeCommand and is not the event's outbox id. */
  commandId?: string;
  outboxId?: string;
  claimToken?: string;
  /** Original start_worker or run_review outbox id. The terminal event and its idempotency key use this id. */
  origOutboxId?: string;
  taskId?: string;
  detail?: string;
  targetTaskIds?: readonly string[];
  mode?: "step" | "final";
  planVersion?: number;
  head?: string;
}):
  | { action: "retry"; delay_ms: 200 }
  | { action: "complete"; events: Array<Record<string, unknown>>; authorization?: StopAuthorization }
  | { action: "dead"; error_code: "worker_unconfirmed" | "orig_outbox_required" | "stop_claim_required"; events: [] } {
  if (!input.confirmedGone) {
    if (input.exception === "none" && input.hardDeadlineReached !== true) return { action: "retry", delay_ms: 200 };
    return { action: "dead", error_code: "worker_unconfirmed", events: [] };
  }
  if (input.exception === "none") return { action: "complete", events: [] };
  if (input.origOutboxId === undefined || input.origOutboxId.length === 0) {
    return { action: "dead", error_code: "orig_outbox_required", events: [] };
  }
  if (
    input.outboxId === undefined ||
    input.outboxId.length === 0 ||
    input.claimToken === undefined ||
    input.claimToken.length === 0
  ) {
    return { action: "dead", error_code: "stop_claim_required", events: [] };
  }
  const authorization = { outbox_id: input.outboxId, claim_token: input.claimToken };
  const linked = input.commandId === undefined ? {} : { command_id: input.commandId };
  if (input.exception === "r22") {
    return {
      action: "complete",
      authorization,
      events: [{
        type: "worker.exited",
        reason: "crashed",
        task_id: input.taskId,
        outbox_id: input.origOutboxId,
        exit_code: null,
        signal: null,
        duration_ms: 0,
        detail: input.detail ?? "dispatcher lost before completion",
        idem_key: `${input.origOutboxId}:worker.exited`,
        ...linked,
      }],
    };
  }
  return {
    action: "complete",
    authorization,
    events: [{
      ...reviewRejected("checks_failed", "interrupted; not rerun"),
      task_id: input.taskId,
      outbox_id: input.origOutboxId,
      target_task_ids: input.targetTaskIds ?? (input.taskId !== undefined ? [input.taskId] : []),
      mode: input.mode ?? "final",
      plan_version: input.planVersion ?? 0,
      head: input.head ?? "",
      idem_key: `${input.origOutboxId}:review.result`,
      ...linked,
    }],
  };
}

export function stopGraceMs(input: { killRequested: boolean; payloadGraceMs: number; remainingMs?: number }): number {
  if (!input.killRequested) return input.payloadGraceMs;
  if (input.remainingMs === undefined) return KILL_GRACE_MS;
  return Math.min(input.remainingMs, KILL_GRACE_MS);
}

export function settleCommandResult(
  input: { stale: boolean; drafts: readonly unknown[] },
  deps: {
    log(line: string): void;
    hit(point: string): void;
    complete(drafts: readonly unknown[]): void | { stale?: boolean; ok?: boolean; reason?: string };
  },
): { written: boolean } {
  if (input.stale) {
    deps.log("command.stale_completion");
    return { written: false };
  }
  deps.hit("disp.before_complete");
  const settled = deps.complete(input.drafts);
  if (settlementStale(settled)) {
    deps.log("command.stale_completion");
    return { written: false };
  }
  return { written: true };
}

function settlementStale(settled: unknown): boolean {
  if (typeof settled !== "object" || settled === null) return false;
  const record = settled as { stale?: unknown; ok?: unknown; reason?: unknown };
  if (record.stale === true) return true;
  return record.ok === false && record.reason === "stale_claim";
}

interface LiveRead {
  live: boolean;
  kill_requested: boolean;
  goal_terminal: boolean;
  stop_requested: boolean;
}

function viewFromLive(view: ReleaseView, live: LiveRead): ReleaseView {
  return {
    ...view,
    live: live.live,
    killRequested: view.killRequested || live.kill_requested,
    terminal: view.terminal || live.goal_terminal,
    stopRequested: view.stopRequested || live.stop_requested,
  };
}

type LaunchStop =
  | { released: false; write: false }
  | { released: false; event: { type: "worker.exited"; reason: "cancelled" | "killed" } | ReturnType<typeof reviewRejected> };

function launchStop(decision: Exclude<ReturnType<typeof planRelease>, { release: true }>): LaunchStop {
  if ("write" in decision) return { released: false, write: false };
  return { released: false, event: decision.event };
}

function beginSpawnStop(reason: string, kind: ReleaseView["kind"]): LaunchStop {
  const mapped = reason === "goal_terminal" ? "terminal" : reason;
  if (mapped !== "kill_requested" && mapped !== "budget_exhausted" && mapped !== "terminal" && mapped !== "stop_requested") {
    return { released: false, write: false };
  }
  if (kind === "run_review") {
    return { released: false, event: reviewRejected("cancelled", "cancelled by kill") };
  }
  const finished = finishRefusedStart({ admitted: false, reason: mapped });
  return finished.spawn ? { released: false, write: false } : { released: false, event: finished.event };
}

export type CleanupKind = "no_process" | "confirmed_gone" | "unconfirmed" | "confirmed";

export async function cleanupSpawnedLauncher(deps: {
  currentOutboxId: string;
  readGroupA?(): { record: LauncherIdentityRecord | null; process: GroupAProcess | null };
  signalGroup?(pid: number, pgid: number): void;
  cleanupLauncher?(): Promise<void>;
  confirmGone?(): boolean;
}): Promise<{ kind: CleanupKind }> {
  if (deps.readGroupA) {
    const decision = authorizeGroupASignal({ ...deps.readGroupA(), currentOutboxId: deps.currentOutboxId });
    if (!decision.signal) return { kind: "unconfirmed" };
    deps.signalGroup?.(decision.pid, decision.pgid);
    // Group B leader_start stays stopped (H-18). A delivered signal is not confirmed_gone.
    return { kind: "confirmed" };
  }
  if (!deps.cleanupLauncher) return { kind: "no_process" };
  await deps.cleanupLauncher();
  if (!deps.confirmGone) return { kind: "unconfirmed" };
  return { kind: deps.confirmGone() ? "confirmed_gone" : "unconfirmed" };
}

export async function runLaunch(deps: {
  view: ReleaseView;
  pause(point: string): Promise<void>;
  hit(point: string): void;
  assertLive(opts?: { lock?: boolean }): Promise<LiveRead>;
  beginSpawn(): Promise<{ ok: true; already?: boolean } | { ok: false; reason: string }>;
  spawnLauncher(): Promise<void>;
  writeReleaseAuthorized(): Promise<void>;
  sendRelease(): Promise<void>;
  appendStarted(): Promise<void>;
  readGroupA?(): { record: LauncherIdentityRecord | null; process: GroupAProcess | null };
  signalGroup?(pid: number, pgid: number): void;
  cleanupLauncher?(): Promise<void>;
  confirmGone?(): boolean;
  currentOutboxId?: string;
}): Promise<{ released: true } | LaunchStop | { released: false; cleanup: CleanupKind; write: false } | { released: false; cleanup: CleanupKind; event: { type: "worker.exited"; reason: "killed" } | ReturnType<typeof reviewRejected> }> {
  let releasedPhase = deps.view.alreadyReleased;
  const releasedView = (): ReleaseView => ({ ...deps.view, alreadyReleased: releasedPhase });
  const afterRelease = async (): Promise<
    | { released: false; cleanup: CleanupKind; write: false }
    | { released: false; cleanup: CleanupKind; event: { type: "worker.exited"; reason: "killed" } | ReturnType<typeof reviewRejected> }
  > => {
    const cleanup = await cleanupSpawnedLauncher({ ...deps, currentOutboxId: deps.currentOutboxId ?? "" });
    if (cleanup.kind !== "confirmed_gone") return { released: false, cleanup: cleanup.kind, write: false };
    if (deps.view.kind === "run_review") {
      return { released: false, cleanup: "confirmed_gone", event: reviewRejected("cancelled", "cancelled by kill") };
    }
    return { released: false, cleanup: "confirmed_gone", event: { type: "worker.exited", reason: "killed" } };
  };
  await deps.pause("disp.after_claim");
  deps.hit("disp.after_claim");
  const claimed = await deps.assertLive();
  const claimedGate = planRelease(viewFromLive(releasedView(), claimed));
  if (!claimedGate.release) return launchStop(claimedGate);
  let spawned = false;
  const reapSpawned = async (
    decision: Exclude<ReturnType<typeof planRelease>, { release: true }>,
  ): Promise<LaunchStop | { released: false; cleanup: CleanupKind; write: false }> => {
    const cleanup = await cleanupSpawnedLauncher({ ...deps, currentOutboxId: deps.currentOutboxId ?? "" });
    if (cleanup.kind === "unconfirmed") return { released: false, cleanup: "unconfirmed", write: false };
    if ("write" in decision) return { released: false, write: false };
    if (cleanup.kind !== "confirmed_gone") return { released: false, cleanup: cleanup.kind, write: false };
    return launchStop(decision);
  };
  try {
  await deps.pause("disp.before_begin_spawn");
  const begun = await deps.beginSpawn();
  deps.hit("disp.after_begin_spawn");
  await deps.pause("disp.after_begin_spawn");
  if (!begun.ok) return beginSpawnStop(begun.reason, deps.view.kind);
  if (begun.already === true) return { released: false, write: false };
  spawned = true;
  await deps.spawnLauncher();
  deps.hit("disp.after_os_spawn");
  await deps.pause("disp.after_os_spawn");
  const locked = await deps.assertLive({ lock: true });
  const lockedGate = planRelease(viewFromLive(releasedView(), locked));
  if (!lockedGate.release) return reapSpawned(lockedGate);
  await deps.pause("disp.between_recheck_and_release");
  await deps.writeReleaseAuthorized();
  await deps.sendRelease();
  releasedPhase = true;
  deps.hit("disp.after_spawn");
  await deps.pause("disp.after_spawn");
  try {
    await deps.appendStarted();
  } catch {
    return afterRelease();
  }
  const after = await deps.assertLive();
  const afterGate = planRelease(viewFromLive(releasedView(), after));
  if (!afterGate.release) return afterRelease();
  return { released: true };
  } catch (error) {
    if (!spawned) throw error;
    const cleanup = await cleanupSpawnedLauncher({ ...deps, currentOutboxId: deps.currentOutboxId ?? "" });
    if (cleanup.kind === "unconfirmed") return { released: false, cleanup: "unconfirmed", write: false };
    return { released: false, cleanup: cleanup.kind, write: false };
  }
}
