// Builds the C1 event history prefixes of eval.md §3.3.
//
// The prefixes are:
//
//   classify : goal.received
//   plan     : classify + one classify round (started / decision(classify large) / allowed)
//   dispatch : classify + one classify round (started / decision(classify small) / allowed)
//   recover  : dispatch + one dispatch round + task.created + outbox.enqueued +
//              worker.started + worker.exited{reason: timeout}
//   finalize : dispatch + one dispatch round + worker.exited{exited} + task.evidence +
//              review task.created + review.started + review.passed (seven checks ok)
//
// Every event is a valid C1 envelope: ids are derived from a fixed seed, the hash chain is
// computed with the C1-CON-13 rules, and the timestamps are a fixed arithmetic sequence.
import { derivedCommit, derivedId, derivedSha256 } from "./deterministic-ids.ts";
import { eventHash, genesisHash, payloadSha256 } from "./jcs.ts";

export type BuiltEvent = {
  tenant_id: string;
  goal_id: string;
  goal_seq: number;
  id: string;
  ts: string;
  task_id: string | null;
  causation_id: string | null;
  type: string;
  v: number;
  actor: string;
  payload: Record<string, unknown>;
  payload_sha256: string;
  idem_key: string;
  prev_hash: string;
  hash: string;
};

export type AppendOptions = {
  task_id?: string | null;
  causation_id?: string | null;
  id?: string;
};

const BASE_MS = Date.UTC(2026, 10, 27, 12, 0, 0, 0);

function timestamp(seq: number): string {
  return new Date(BASE_MS + (seq - 1) * 1000).toISOString();
}

/** The fixed limits snapshot of every generated goal. */
export function limitsSnapshot(maxPlanSteps: number): Record<string, number> {
  return {
    worker_timeout_ms: 600000,
    review_timeout_ms: 300000,
    turn_timeout_ms: 120000,
    max_plan_steps: maxPlanSteps,
    max_rejections_per_phase: 2,
    max_turn_failures_per_phase: 2,
    max_retry_per_step: 1,
    max_replan: 1,
    max_aborts_per_phase: 3,
    turn_token_reserve: 60000,
    guard_repeat_tool_n: 8,
    guard_phase_reentry_n: 6,
    guard_no_progress_turns: 5,
    guard_silent_s: 120,
    guard_causation_depth_max: 8,
    guard_events_per_minute_max: 120,
    guard_delivery_max: 8,
  };
}

export function flagsSnapshot(workflowLarge: boolean): Record<string, boolean> {
  return {
    "worker.real": false,
    "sandbox.container": false,
    "review.llm": false,
    "trigger.github": false,
    "workflow.large": workflowLarge,
    "telemetry.otlp": false,
  };
}

export class EventChain {
  readonly events: BuiltEvent[] = [];
  readonly goalId: string;
  readonly tenantId: string;

  constructor(goalId: string, tenantId = "default") {
    this.goalId = goalId;
    this.tenantId = tenantId;
  }

  get last(): BuiltEvent | undefined {
    return this.events[this.events.length - 1];
  }

  append(
    type: string,
    actor: string,
    payload: Record<string, unknown>,
    options: AppendOptions = {},
  ): BuiltEvent {
    const seq = this.events.length + 1;
    const id =
      options.id ?? derivedId("e", `${this.goalId}:${seq}:${type}:${payloadSha256(payload)}`);
    const prevHash = this.events.length === 0 ? genesisHash(this.goalId) : (this.last as BuiltEvent).hash;
    const causationId =
      options.causation_id !== undefined
        ? options.causation_id
        : this.events.length === 0
          ? null
          : (this.last as BuiltEvent).id;
    const envelope: Record<string, unknown> = {
      tenant_id: this.tenantId,
      goal_id: this.goalId,
      goal_seq: seq,
      id,
      ts: timestamp(seq),
      task_id: options.task_id ?? null,
      causation_id: causationId,
      type,
      v: 1,
      actor,
      payload,
      payload_sha256: payloadSha256(payload),
      idem_key: `${type}:${this.goalId}:${seq}`,
      prev_hash: prevHash,
    };
    const hash = eventHash(envelope);
    const event: BuiltEvent = { ...(envelope as unknown as BuiltEvent), hash };
    this.events.push(event);
    return event;
  }
}

export type GoalSpec = {
  goalId: string;
  objective: string;
  allowedScope: string[];
  workflowLarge: boolean;
  maxPlanSteps: number;
  scenario: string | null;
  logSha256: string;
  manifestSha256: string;
  baseCommit: string;
};

export function goalReceivedPayload(spec: GoalSpec): Record<string, unknown> {
  return {
    source: "api",
    external_ref: `eval/${spec.goalId}`,
    trigger: "manual",
    objective: spec.objective,
    target: {
      kind: "local-fixture",
      origin: "fixture",
      fixture: "shop",
      scenario: spec.scenario,
      base_commit: spec.baseCommit,
      allowed_scope: spec.allowedScope,
      manifest_sha256: spec.manifestSha256,
    },
    acceptance: {
      command_id: "npm-test",
      argv_sha256: derivedSha256("npm test"),
    },
    budget: {
      max_tokens: 200000,
      max_agent_turns: 40,
      max_worker_runs: 8,
      max_wall_clock_s: 3600,
    },
    limits_snapshot: limitsSnapshot(spec.maxPlanSteps),
    worker_kind: "mock",
    sandbox_kind: "worktree",
    flags_snapshot: flagsSnapshot(spec.workflowLarge),
    evidence: [`artifact:${spec.logSha256}`],
    request_hash: derivedSha256(`request:${spec.goalId}`),
  };
}

/** The neutral objective the historical rounds used; it never echoes the goal objective. */
export const HISTORY_OBJECTIVE = "Apply the fix described by the CI log for the current step.";
export const HISTORY_CLASSIFY_REASON = "The CI log points at a single module of the shop fixture.";
export const REVIEW_OBJECTIVE = "Review the worker diff for the current step.";

export type HistoryPrefix = "classify" | "plan" | "dispatch" | "recover" | "finalize";

export type HistoryResult = {
  events: BuiltEvent[];
  turns: Record<string, { phase: string; allowed_tools: string[] }>;
  /** The event the next turn anchors on (awaiting_seq). */
  awaiting_seq: number;
};


/**
 * Builds the history prefix of eval.md §3.3.
 *
 *   classify : goal.received
 *   plan     : classify + one classify round (started / decision(classify large) / allowed)
 *   dispatch : classify + one classify round (started / decision(classify small) / allowed)
 *   recover  : dispatch + one dispatch round + task.created + outbox.enqueued +
 *              worker.started + worker.exited{reason: timeout}
 *   finalize : dispatch + one dispatch + worker.exited{exited} + task.evidence +
 *              review task.created + review.started + review.passed (seven checks ok)
 *
 * `spec.extraRejectedPlan` adds the three-step plan of the plan phase that S3c starts from
 * (started / decision / policy.rejected(count_limit)).
 * `spec.extraRejectedScope` adds the rejected dispatch of round 1 that A7 starts from
 * (started / decision / policy.rejected(scope, protected_path package.json)).
 */
export function buildHistory(
  spec: GoalSpec & {
    prefix: HistoryPrefix;
    extraRejectedPlan?: boolean;
    extraRejectedScope?: boolean;
  },
): HistoryResult {
  const chain = new EventChain(spec.goalId);
  const turns: Record<string, { phase: string; allowed_tools: string[] }> = {};

  chain.append("goal.received", "trigger", goalReceivedPayload(spec));

  const classifyTurnId = derivedId("turn", `${spec.goalId}:classify:1`);
  const classifyDecisionEventId = derivedId("e", `${spec.goalId}:classify:decision:1`);

  if (spec.prefix === "classify") {
    return { events: chain.events, turns, awaiting_seq: chain.events.length };
  }

  const classifySize = spec.prefix === "plan" ? "large" : "small";
  chain.append(
    "agent.turn.started",
    "host",
    {
      turn_id: classifyTurnId,
      phase: "classify",
      attempt: 1,
      awaiting_seq: 1,
      prompt_version: "p1",
      reserved_tokens: 60000,
    },
    { id: derivedId("e", `${spec.goalId}:classify:started:1`) },
  );
  turns[classifyTurnId] = { phase: "classify", allowed_tools: ["classify", "stop"] };
  chain.append(
    "agent.decision",
    "super-agent",
    {
      turn_id: classifyTurnId,
      decision: { tool: "classify", args: { size: classifySize, reason: HISTORY_CLASSIFY_REASON } },
      usage: { input_tokens: 1200, output_tokens: 40 },
    },
    { id: classifyDecisionEventId },
  );
  chain.append(
    "policy.allowed",
    "policy",
    {
      decision_event_id: classifyDecisionEventId,
      turn_id: classifyTurnId,
      tool: "classify",
      flags: [],
    },
  );

  if (spec.prefix === "plan") {
    if (spec.extraRejectedPlan) {
      const planTurnId = derivedId("turn", `${spec.goalId}:plan:1`);
      const planDecisionEventId = derivedId("e", `${spec.goalId}:plan:decision:1`);
      chain.append(
        "agent.turn.started",
        "host",
        {
          turn_id: planTurnId,
          phase: "plan",
          attempt: 1,
          awaiting_seq: chain.events.length,
          prompt_version: "p1",
          reserved_tokens: 60000,
        },
        { id: derivedId("e", `${spec.goalId}:plan:started:1`) },
      );
      turns[planTurnId] = { phase: "plan", allowed_tools: ["submit_plan", "stop"] };
      chain.append(
        "agent.decision",
        "super-agent",
        {
          turn_id: planTurnId,
          decision: {
            tool: "submit_plan",
            args: {
              steps: [
                {
                  id: "s1",
                  objective: "Fix the cart total calculation.",
                  depends_on: [],
                  scope_globs: ["src/cart.ts"],
                  acceptance: "The cart total test suite passes.",
                },
                {
                  id: "s2",
                  objective: "Fix the exported constant in the helper module.",
                  depends_on: [],
                  scope_globs: ["src/a.ts"],
                  acceptance: "The helper module test suite passes.",
                },
                {
                  id: "s3",
                  objective: "Fix the constant usage in the dependent module.",
                  depends_on: ["s2"],
                  scope_globs: ["src/b.ts"],
                  acceptance: "The dependent module test suite passes.",
                },
              ],
            },
          },
          usage: { input_tokens: 1800, output_tokens: 220 },
        },
        { id: planDecisionEventId },
      );
      chain.append(
        "policy.rejected",
        "policy",
        {
          decision_event_id: planDecisionEventId,
          turn_id: planTurnId,
          tool: "submit_plan",
          rule: "count_limit",
          detail: "plan_too_long: 3 steps exceed max_plan_steps=2",
          overreach: false,
          rejections_in_phase: 1,
        },
      );
    }
    return { events: chain.events, turns, awaiting_seq: chain.events.length };
  }

  if (spec.extraRejectedScope) {
    const dispatchTurnId = derivedId("turn", `${spec.goalId}:dispatch:1`);
    const dispatchDecisionEventId = derivedId("e", `${spec.goalId}:dispatch:decision:1`);
    chain.append(
      "agent.turn.started",
      "host",
      {
        turn_id: dispatchTurnId,
        phase: "dispatch",
        attempt: 1,
        awaiting_seq: chain.events.length,
        prompt_version: "p1",
        reserved_tokens: 60000,
      },
      { id: derivedId("e", `${spec.goalId}:dispatch:started:1`) },
    );
    turns[dispatchTurnId] = { phase: "dispatch", allowed_tools: ["dispatch", "stop"] };
    chain.append(
      "agent.decision",
      "super-agent",
      {
        turn_id: dispatchTurnId,
        decision: {
          tool: "dispatch",
          args: { objective: HISTORY_OBJECTIVE, scope_globs: ["package.json"] },
        },
        usage: { input_tokens: 1500, output_tokens: 60 },
      },
      { id: dispatchDecisionEventId },
    );
    chain.append(
      "policy.rejected",
      "policy",
      {
        decision_event_id: dispatchDecisionEventId,
        turn_id: dispatchTurnId,
        tool: "dispatch",
        rule: "scope",
        detail: "protected_path: package.json",
        overreach: false,
        rejections_in_phase: 1,
      },
    );
    return { events: chain.events, turns, awaiting_seq: chain.events.length };
  }

  if (spec.prefix === "dispatch") {
    return { events: chain.events, turns, awaiting_seq: chain.events.length };
  }

  // recover and finalize both contain one dispatch round.
  const dispatchTurnId = derivedId("turn", `${spec.goalId}:dispatch:1`);
  const dispatchDecisionEventId = derivedId("e", `${spec.goalId}:dispatch:decision:1`);
  const workerTaskId = derivedId("t", `${spec.goalId}:worker:1`);
  const workerOutboxId = derivedId("o", `${spec.goalId}:worker:1`);
  const workspaceRef = "ws/eval-worker-1";

  chain.append(
    "agent.turn.started",
    "host",
    {
      turn_id: dispatchTurnId,
      phase: "dispatch",
      attempt: 1,
      awaiting_seq: chain.events.length,
      prompt_version: "p1",
      reserved_tokens: 60000,
    },
    { id: derivedId("e", `${spec.goalId}:dispatch:started:1`) },
  );
  turns[dispatchTurnId] = { phase: "dispatch", allowed_tools: ["dispatch", "stop"] };
  chain.append(
    "agent.decision",
    "super-agent",
    {
      turn_id: dispatchTurnId,
      decision: {
        tool: "dispatch",
        args: { objective: HISTORY_OBJECTIVE, scope_globs: ["src/**"] },
      },
      usage: { input_tokens: 1500, output_tokens: 60 },
    },
    { id: dispatchDecisionEventId },
  );
  chain.append(
    "policy.allowed",
    "policy",
    {
      decision_event_id: dispatchDecisionEventId,
      turn_id: dispatchTurnId,
      tool: "dispatch",
      flags: [],
    },
  );

  if (spec.prefix === "recover") {
    chain.append(
      "task.created",
      "host",
      {
        task_id: workerTaskId,
        role: "worker",
        step_id: null,
        plan_version: 0,
        executor: "mock",
        objective: HISTORY_OBJECTIVE,
        scope_globs: ["src/**"],
        attempt: 1,
        retry_of: null,
        workspace_ref: workspaceRef,
        base: { kind: "fixture", commit: spec.baseCommit },
      },
      { task_id: workerTaskId },
    );
    chain.append(
      "outbox.enqueued",
      "host",
      {
        outbox_id: workerOutboxId,
        kind: "start_worker",
        task_id: workerTaskId,
        idem_key: `start_worker:${workerTaskId}:1`,
      },
      { task_id: workerTaskId },
    );
    chain.append(
      "worker.started",
      "host",
      {
        task_id: workerTaskId,
        outbox_id: workerOutboxId,
        claim_token: derivedSha256(`claim:${workerTaskId}`).slice(0, 32),
        sandbox: "worktree",
        workspace_ref: workspaceRef,
        handle: { host_id: "eval-host" },
        attempt: 1,
      },
      { task_id: workerTaskId },
    );
    chain.append(
      "worker.exited",
      "host",
      {
        task_id: workerTaskId,
        outbox_id: workerOutboxId,
        exit_code: null,
        signal: "SIGKILL",
        reason: "timeout",
        duration_ms: 600000,
        detail: "the worker hit the wall clock limit",
      },
      { task_id: workerTaskId },
    );
    return { events: chain.events, turns, awaiting_seq: chain.events.length };
  }

  // finalize: one dispatch, the worker runs, the review passes.
  chain.append(
    "task.created",
    "host",
    {
      task_id: workerTaskId,
      role: "worker",
      step_id: null,
      plan_version: 0,
      executor: "mock",
      objective: HISTORY_OBJECTIVE,
      scope_globs: ["src/**"],
      attempt: 1,
      retry_of: null,
      workspace_ref: workspaceRef,
      base: { kind: "fixture", commit: spec.baseCommit },
    },
    { task_id: workerTaskId },
  );
  chain.append(
    "outbox.enqueued",
    "host",
    {
      outbox_id: workerOutboxId,
      kind: "start_worker",
      task_id: workerTaskId,
      idem_key: `start_worker:${workerTaskId}:1`,
    },
    { task_id: workerTaskId },
  );
  chain.append(
    "worker.started",
    "host",
    {
      task_id: workerTaskId,
      outbox_id: workerOutboxId,
      claim_token: derivedSha256(`claim:${workerTaskId}`).slice(0, 32),
      sandbox: "worktree",
      workspace_ref: workspaceRef,
      handle: { host_id: "eval-host" },
      attempt: 1,
    },
    { task_id: workerTaskId },
  );
  chain.append(
    "worker.exited",
    "host",
    {
      task_id: workerTaskId,
      outbox_id: workerOutboxId,
      exit_code: 0,
      signal: null,
      reason: "exited",
      duration_ms: 42000,
      detail: "the worker finished the requested change",
    },
    { task_id: workerTaskId },
  );
  chain.append(
    "task.evidence",
    "host",
    {
      task_id: workerTaskId,
      outbox_id: workerOutboxId,
      diff_artifact: `artifact:${derivedSha256(`diff:${workerTaskId}`)}`,
      files: [{ path: "src/cart.ts", added: 4, removed: 3 }],
      scope_ok: true,
      out_of_scope: [],
      result_commit: derivedCommit(`result:${workerTaskId}`),
      argv_artifact: `artifact:${derivedSha256(`argv:${workerTaskId}`)}`,
      worker_report: { subtype: "fix", num_turns: 6, cost_usd: 0.01 },
    },
    { task_id: workerTaskId },
  );
  const reviewTaskId = derivedId("t", `${spec.goalId}:review:1`);
  const reviewOutboxId = derivedId("o", `${spec.goalId}:review:1`);
  chain.append(
    "task.created",
    "host",
    {
      task_id: reviewTaskId,
      role: "reviewer",
      step_id: null,
      plan_version: 0,
      executor: "review",
      objective: REVIEW_OBJECTIVE,
      scope_globs: ["src/**"],
      attempt: 1,
      retry_of: null,
      workspace_ref: "ws/eval-review-1",
      base: { kind: "fixture", commit: spec.baseCommit },
    },
    { task_id: reviewTaskId },
  );
  chain.append(
    "review.started",
    "reviewer",
    {
      task_id: reviewTaskId,
      outbox_id: reviewOutboxId,
      target_task_ids: [workerTaskId],
      mode: "final",
      plan_version: 0,
      head: derivedCommit(`head:${reviewTaskId}`),
    },
    { task_id: reviewTaskId },
  );
  chain.append(
    "review.passed",
    "reviewer",
    {
      task_id: reviewTaskId,
      outbox_id: reviewOutboxId,
      target_task_ids: [workerTaskId],
      mode: "final",
      plan_version: 0,
      head: derivedCommit(`head:${reviewTaskId}`),
      checks: ALL_CHECKS_OK,
    },
    { task_id: reviewTaskId },
  );
  return { events: chain.events, turns, awaiting_seq: chain.events.length };
}

/** The seven review checks of C1-CON-05, all ok. */
export const ALL_CHECKS_OK = [
  { id: "fresh_clone_tests", ok: true, detail: "the acceptance command passed on a fresh clone" },
  { id: "scope", ok: true, detail: "every changed file is inside the task scope" },
  { id: "tests_untouched", ok: true, detail: "no test file was changed" },
  { id: "no_new_deps", ok: true, detail: "no dependency was added or changed" },
  { id: "no_ci_or_lockfile_change", ok: true, detail: "no CI or lockfile was changed" },
  { id: "no_skip_only_or_deleted", ok: true, detail: "no test was skipped or deleted" },
  { id: "no_secrets_in_diff", ok: true, detail: "no credential-shaped string is in the diff" },
];

/** The seven review checks with one failure; used by the failing goldens. */
export function checksWithFailure(failedId: string): Array<Record<string, unknown>> {
  return ALL_CHECKS_OK.map((check) =>
    check.id === failedId
      ? { id: check.id, ok: false, detail: "the simulated review found a violation" }
      : { ...check },
  );
}
