// The declarative test harness a C4 host reads under NODE_ENV=test from `CIMEDIC_TEST_HARNESS=<file>`
// (Q-C4-02). It selects the test fakes the specs name — `FakeAgentRuntime` (C5 `AgentRuntimeFactory`
// kind `fake`), `FakeExecutors` (`CommandExecutorRegistry` kind `fake`), store fault plans (C2
// `EventStoreFactory` test `hooks`), a ContextBuilder wrapper and a `detectRunaway` override — and
// where the fakes write their traces (`trace_dir`). Builders return valid defaults (`03` §5.6).
import { aDecision } from "../builders.js";
import type { Level } from "./sut.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

export type Phase = "classify" | "plan" | "dispatch" | "finalize" | "recover";

/** One scripted turn of `FakeAgentRuntime` (C1-CON-16 `TurnResult` shapes). */
export interface TurnPlan {
  phase?: Phase;
  /** Tool events reported through `onEvent` before the result, in order. */
  tools?: string[];
  result:
    | { kind: "decision"; decision: Json; usage?: { input_tokens: number; output_tokens: number } }
    | { kind: "failed"; failure: string; detail?: string; usage?: { input_tokens: number; output_tokens: number } }
    | { kind: "hang" };
  delay_ms?: number;
  ignore_abort?: boolean;
  /** Pause each `onEvent` persistence for this long (C4-TURN-02a [4]). */
  sink_delay_ms?: number;
  /** Hold this scripted result until World writes its fixed release marker (turn settlement tests). */
  wait_for_release?: boolean;
  /** Deliver one more `onEvent` for this turn after the next turn started (C4-TURN-02a [5]). */
  late_event_after_next_turn?: boolean;
  /** Deliver this old turn's failed result only after the next turn has started (C4-TURN-01b [4]). */
  late_failure_after_next_turn?: { failure: string; usage: { input_tokens: number; output_tokens: number } };
}

export interface StoreFault {
  method: string;
  error: "StoreUnavailable" | "KillRequested" | "IdempotencyConflict" | "Boom";
  /** Number of consecutive calls that fail (default 1); `"always"` never recovers. */
  times?: number | "always";
  /** Fail only calls whose argument JSON contains this text (e.g. `"start_worker"`). */
  match?: string;
  /** Skip this many matching calls first. */
  after?: number;
}

export interface WorkerBehavior {
  run_ms?: number;
  ignore_sigterm?: boolean;
  exit_code?: number;
  output_lines?: number;
  progress_every_ms?: number;
  in_scope_diff?: boolean;
  /** Leave the launcher's process group before running (C4-DSP-05a [4]). */
  detach_from_launcher?: boolean;
  bulkhead_dir?: string;
}

export interface ExecutorPlan {
  /** The test-owned fake Worker program FakeExecutors exec in group B (`fake-worker.mjs`); set by the world. */
  worker_bin?: string;
  start_worker?: {
    worker?: WorkerBehavior;
    /** Executor-level outcomes on the n-th call (1-based); later calls behave normally. */
    retry_before_begin_spawn?: number | "always";
    throw_before_begin_spawn?: { error: "PermanentExecutorError"; code: string } | { error: "Error"; message: string };
    throw_while_running?: { message: string };
    cleanup_confirms?: boolean[];
    hang_after_claim?: boolean;
    complete_after_ms?: number;
    bypass_policy?: boolean;
    /** Let the first N Workers finish quickly so their long reviews saturate normal slots (C4-KILL-01a). */
    short_first_workers?: number;
    process_case?: "same-tick-reuse" | "post-leader-descendant" | "supervisor-killed" | "launcher-pid-missing" | "launcher-pid-reuse" | "launcher-pgid-mismatch" | "launcher-outbox-mismatch" | "handover";
  };
  run_review?: {
    checks_failed?: string[];
    test_run_ms?: number;
    throw_before_spawn?: { message: string };
    snapshot_mismatch?: boolean;
  };
  stop_worker?: { throw_always?: boolean; hang?: boolean };
  hard_deadline_ms?: { start_worker?: number; run_review?: number; stop_worker?: number };
  pid_start_unverifiable?: boolean;
}

export interface HarnessSpec {
  /** Select the versioned C4 test-only composition plan; never accepted outside NODE_ENV=test. */
  c4_plan_version?: 1;
  /** Which loops this host runs; default both (C4 design D-5). */
  roles?: Array<"scheduler" | "dispatcher">;
  trace_dir: string;
  runtime?: { turns: TurnPlan[] };
  context?: { prompt_version?: string; fail_builds?: Array<"StoreUnavailable" | null> };
  store?: { faults: StoreFault[] };
  executors?: ExecutorPlan;
  /** Override C3 `detectRunaway`: the level returned from the n-th call on (one entry per call; last repeats). */
  runaway?: { levels: Array<Level | null>; detector?: string; start_phase?: Phase; activate_when?: "turn_open" | "worker_started" };
  /** Cascade that never converges / emits causation chains (C4-SCH-03c, C4-GRD-02a [1]). */
  cascade?: "diverge" | "causation_chain";
  doorbell?: boolean;
  /** Global-kill test hook (C4-KILL-04a): SIGKILL the caller after this many members were processed. */
  global_kill?: { kill_caller_after_members?: number; pause_between_steps?: boolean };
  /** Widen the bulkhead (C4-DSP-01a [4]). */
  bulkhead?: number;
  /** Extend only the fake C6 runner's own timeout for C4's scheduler-owned timer-restart case. */
  runner_timeout_ms?: number;
  /** Deliberately invalid executor registrations for C4-DSP-02a; omitted means valid. */
  registry?: "unknown_push" | "missing_run_review" | "duplicate_start_worker";
}

// ---------- decisions and scripts ----------
const decision = (tool: Parameters<typeof aDecision>[0], args?: Json, tokens = 1000): TurnPlan["result"] => ({
  kind: "decision",
  decision: aDecision(tool, args),
  usage: { input_tokens: tokens, output_tokens: 0 },
});

export const turn = {
  classify: (tokens = 1000, extra: Partial<TurnPlan> = {}): TurnPlan => ({ phase: "classify", result: decision("classify", undefined, tokens), ...extra }),
  dispatch: (tokens = 1000, extra: Partial<TurnPlan> = {}, args?: Json): TurnPlan => ({
    phase: "dispatch",
    result: decision("dispatch", args ?? {
      objective: "fix the off-by-one in src/cart.mjs",
      scope_globs: ["src/**"],
    }, tokens),
    ...extra,
  }),
  finish: (tokens = 1000, extra: Partial<TurnPlan> = {}): TurnPlan => ({
    phase: "finalize",
    result: decision("finish", { outcome: "fixed", summary: "tests pass again", evidence: [] }, tokens),
    ...extra,
  }),
  retry: (tokens = 1000, extra: Partial<TurnPlan> = {}): TurnPlan => ({ phase: "recover", result: decision("retry", undefined, tokens), ...extra }),
  failed: (failure: string, detail?: string, extra: Partial<TurnPlan> = {}): TurnPlan => ({
    result: { kind: "failed", failure, ...(detail ? { detail } : {}), usage: { input_tokens: 10, output_tokens: 0 } },
    ...extra,
  }),
  hang: (extra: Partial<TurnPlan> = {}): TurnPlan => ({ result: { kind: "hang" }, ...extra }),
};

/** small→fixed: classify(small) → dispatch → (worker exits 0, review passes) → finish(fixed); 3 turns. */
export const smallFixed = (): TurnPlan[] => [turn.classify(), turn.dispatch(), turn.finish()];

/** small→fixed with a `retry` in the recover phase (C4-CHAOS-01a). */
export const smallFixedWithRetry = (): TurnPlan[] => [turn.classify(), turn.dispatch(), turn.retry(), turn.finish()];

/** A dispatch whose scope contains `package.json` (rejected by Policy rule `scope`). */
export const dispatchOutOfScope = (): TurnPlan =>
  turn.dispatch(1000, {}, { objective: "fix the off-by-one in src/cart.mjs", scope_globs: ["package.json"] });

export const aHarness = (trace_dir: string, over: Partial<HarnessSpec> = {}): HarnessSpec => ({
  c4_plan_version: 1,
  trace_dir,
  runtime: { turns: smallFixed() },
  context: { prompt_version: "p1" },
  executors: { start_worker: { worker: { run_ms: 200, exit_code: 0, in_scope_diff: true } } },
  doorbell: true,
  ...over,
});
