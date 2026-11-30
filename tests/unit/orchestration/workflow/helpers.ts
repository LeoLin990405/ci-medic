// Test harness for C3 workflow unit tests: event builders, single-step cascader, and C1 validator.
import { createHash } from "node:crypto";
import { expect } from "vitest";
import { step } from "../../../../src/orchestration/index.js";
import { DEFAULT_BUDGET } from "../../../../src/orchestration/domain/budget.js";
import { createInitialState } from "../../../../src/orchestration/domain/initial-state.js";
import type {
  Deps,
  Effect,
  EventDraft,
  EventEnvelope,
  WorkflowState,
} from "../../../../src/orchestration/domain/types.js";
import {
  eventHash,
  genesisHash,
  payloadSha256,
  validateEvent,
  validator,
} from "../../../../src/shared-kernel/index.js";
import {
  COMMIT_A,
  COMMIT_B,
  ID,
  SHA_A,
  SHA_B,
  aLimitsSnapshot,
  checks,
  flagsSnapshot,
} from "../../../helpers/builders.js";

export const sha256 = (s: string): string =>
  createHash("sha256").update(s, "utf8").digest("hex");

export const DEPS: Deps = { hash: sha256 };
export const COMMIT_C = "c".repeat(40);
export const COMMIT_D = "d".repeat(40);
export const ARTIFACT_1 = `artifact:${SHA_A}`;
export const ARTIFACT_2 = `artifact:${SHA_B}`;

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function makeUlid(n: number): string {
  // 26-char Crockford Base32 ULID: 01JD + 22 chars encoding n
  let x = n;
  const tail: string[] = [];
  for (let i = 0; i < 22; i += 1) {
    tail.unshift(CROCKFORD[x % 32] ?? "0");
    x = Math.floor(x / 32);
  }
  return `01JD${tail.join("")}`;
}

export function validateEffectContracts(
  effects: readonly Effect[],
  goalId: string,
  prevHash: string,
  startSeq: number,
  ts: string,
  nextEventCounter: () => number,
): void {
  let seq = startSeq;
  let prev = prevHash;
  for (const eff of effects) {
    if (eff.type === "emit") {
      const id = `e_${makeUlid(nextEventCounter())}`;
      const pSha = payloadSha256(eff.draft.payload);
      const hash = eventHash(prev, {
        tenant_id: "default",
        goal_id: goalId,
        goal_seq: seq,
        id,
        ts,
        task_id: eff.draft.task_id,
        causation_id: eff.draft.causation_id,
        type: eff.draft.type,
        v: eff.draft.v,
        actor: eff.draft.actor,
        payload_sha256: pSha,
        idem_key: eff.draft.idem_key,
      });
      const env = {
        tenant_id: "default",
        goal_id: goalId,
        goal_seq: seq,
        id,
        ts,
        task_id: eff.draft.task_id,
        causation_id: eff.draft.causation_id,
        type: eff.draft.type,
        v: eff.draft.v,
        actor: eff.draft.actor,
        payload: eff.draft.payload,
        payload_sha256: pSha,
        idem_key: eff.draft.idem_key,
        prev_hash: prev,
        hash,
      };
      const res = validateEvent(env);
      expect(res.ok, `emit ${eff.draft.type} failed C1 validateEvent: ${JSON.stringify(res)}`).toBe(true);
      prev = hash;
      seq += 1;
    } else if (eff.type === "enqueue") {
      const schemaName = `commands/${eff.kind}.v1.schema.json`;
      const res = validator(schemaName)(eff.payload);
      expect(res.ok, `enqueue ${eff.kind} failed C1 validator: ${JSON.stringify(res)}`).toBe(true);
    }
  }
}

export interface StepRecord {
  readonly event: EventEnvelope;
  readonly effects: readonly Effect[];
}

export class WorkflowHarness {
  readonly goalId: string;
  state: WorkflowState;
  readonly events: EventEnvelope[] = [];
  readonly records: StepRecord[] = [];
  private seq = 0;
  private idCounter = 100;
  private outboxCounter = 100;
  private turnCounter = 100;
  private clockMs: number;
  private prevHash: string;
  private lastEventId: string | null = null;
  readonly outboxByTask = new Map<string, string>();
  readonly stopOutboxByTask = new Map<string, string>();
  readonly reviewOutboxByTask = new Map<string, string>();

  constructor(goalId = ID.goal, startIso = "2026-11-27T10:00:00.000Z") {
    this.goalId = goalId;
    this.state = createInitialState();
    this.clockMs = Date.parse(startIso);
    this.prevHash = genesisHash("default", goalId);
  }

  nextTs(advanceMs = 1000): string {
    this.clockMs += advanceMs;
    return new Date(this.clockMs).toISOString();
  }

  currentTs(): string {
    return new Date(this.clockMs).toISOString();
  }

  newTurnId(): string {
    this.turnCounter += 1;
    return `turn_${makeUlid(this.turnCounter)}`;
  }

  newOutboxId(): string {
    this.outboxCounter += 1;
    return `o_${makeUlid(this.outboxCounter)}`;
  }

  makeEvent(
    type: string,
    payload: Record<string, unknown>,
    opts: {
      actor?: string;
      task_id?: string | null;
      causation_id?: string | null;
      idem_key?: string;
      ts?: string;
      id?: string;
      validate?: boolean;
    } = {},
  ): EventEnvelope {
    this.seq += 1;
    this.idCounter += 1;
    const id = opts.id ?? `e_${makeUlid(this.idCounter)}`;
    const ts = opts.ts ?? this.nextTs(1000);
    const taskId =
      opts.task_id !== undefined
        ? opts.task_id
        : typeof payload["task_id"] === "string"
          ? (payload["task_id"] as string)
          : null;
    const causationId =
      opts.causation_id !== undefined
        ? opts.causation_id
        : type === "goal.received"
          ? null
          : this.lastEventId ?? ID.eventGoalReceived;
    const actor = opts.actor ?? defaultActor(type);
    const idemKey = opts.idem_key ?? `${type}:${this.seq}`;
    const pSha = payloadSha256(payload);
    const hash = eventHash(this.prevHash, {
      tenant_id: "default",
      goal_id: this.goalId,
      goal_seq: this.seq,
      id,
      ts,
      task_id: taskId,
      causation_id: causationId,
      type,
      v: 1,
      actor,
      payload_sha256: pSha,
      idem_key: idemKey,
    });
    const env: EventEnvelope = {
      tenant_id: "default",
      goal_id: this.goalId,
      goal_seq: this.seq,
      id,
      ts,
      task_id: taskId,
      causation_id: causationId,
      type,
      v: 1,
      actor,
      payload,
      payload_sha256: pSha,
      idem_key: idemKey,
      prev_hash: this.prevHash,
      hash,
    };
    if (opts.validate !== false) {
      const checkRes = validateEvent(env);
      expect(checkRes.ok, `fixture event ${type} invalid: ${JSON.stringify(checkRes)}`).toBe(true);
    }
    this.prevHash = hash;
    this.lastEventId = id;
    return env;
  }

  /** Step a single event WITHOUT cascading (for testing single-step semantics). */
  stepOne(event: EventEnvelope, validateEffects = true): Effect[] {
    const res = step(this.state, event, DEPS);
    if (validateEffects) {
      let c = this.idCounter + 50000;
      validateEffectContracts(
        res.effects,
        this.goalId,
        this.prevHash,
        this.seq + 1,
        event.ts,
        () => {
          c += 1;
          return c;
        },
      );
    }
    this.state = res.state;
    this.events.push(event);
    this.records.push({ event, effects: res.effects });
    return res.effects;
  }

  /** Step an event AND cascade all emitted drafts and outbox.enqueued registrations like C4. */
  stepCascade(event: EventEnvelope, validateEffects = true): Effect[] {
    const allEffects: Effect[] = [];
    const queue: Array<() => EventEnvelope> = [() => event];

    while (queue.length > 0) {
      const nextFactory = queue.shift()!;
      const ev = nextFactory();
      const effects = this.stepOne(ev, validateEffects);
      allEffects.push(...effects);

      for (const eff of effects) {
        if (eff.type === "emit") {
          const draft: EventDraft = eff.draft;
          queue.push(() =>
            this.makeEvent(draft.type, draft.payload as Record<string, unknown>, {
              actor: draft.actor,
              task_id: draft.task_id,
              causation_id: draft.causation_id,
              idem_key: draft.idem_key,
              ts: ev.ts,
            }),
          );
        } else if (eff.type === "enqueue") {
          const outboxId = this.newOutboxId();
          const taskId = eff.task_id;
          if (eff.kind === "start_worker" && taskId) {
            this.outboxByTask.set(taskId, outboxId);
          } else if (eff.kind === "stop_worker" && taskId) {
            this.stopOutboxByTask.set(taskId, outboxId);
          } else if (eff.kind === "run_review" && taskId) {
            this.reviewOutboxByTask.set(taskId, outboxId);
          }
          queue.push(() =>
            this.makeEvent(
              "outbox.enqueued",
              {
                outbox_id: outboxId,
                kind: eff.kind,
                task_id: taskId,
                idem_key: eff.idem_key,
              },
              { actor: "host", task_id: taskId, causation_id: ev.id, ts: ev.ts },
            ),
          );
        }
      }
    }

    return allEffects;
  }

  receiveGoal(overrides: Record<string, unknown> = {}): Effect[] {
    const targetOverride = overrides["target"] as Record<string, unknown> | undefined;
    const limitsOverride = overrides["limits_snapshot"] as Record<string, unknown> | undefined;
    const flagsOverride = overrides["flags_snapshot"] as Record<string, unknown> | undefined;
    const budgetOverride = overrides["budget"] as Record<string, unknown> | undefined;
    const payload: Record<string, unknown> = {
      source: "api",
      external_ref: "ref-01",
      trigger: "local-ci",
      objective: "Fix failing unit test",
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "s1",
        base_commit: COMMIT_A,
        allowed_scope: ["src/**"],
        manifest_sha256: SHA_A,
        ...(targetOverride ?? {}),
      },
      acceptance: {
        command_id: "test",
        argv_sha256: targetOverride?.["origin"] === "external" ? null : SHA_B,
      },
      budget: { ...DEFAULT_BUDGET, ...(budgetOverride ?? {}) },
      limits_snapshot: {
        ...aLimitsSnapshot(),
        guard_repeat_tool_n: 8,
        ...(limitsOverride ?? {}),
      },
      worker_kind: "mock",
      sandbox_kind: "worktree",
      flags_snapshot: flagsSnapshot({
        "workflow.large": true,
        ...(flagsOverride ?? {}),
      }),
      evidence: [],
      mock_output: null,
      request_hash: SHA_A,
    };
    for (const [k, v] of Object.entries(overrides)) {
      if (k !== "target" && k !== "limits_snapshot" && k !== "flags_snapshot" && k !== "budget") {
        payload[k] = v;
      }
    }
    return this.stepCascade(
      this.makeEvent("goal.received", payload, {
        actor: "trigger",
        causation_id: null,
        idem_key: "root:goal.received",
        ts: this.currentTs(),
      }),
    );
  }

  startTurn(opts: {
    turnId?: string;
    reservedTokens?: number;
    phase?: string;
    attempt?: number;
    awaiting_seq?: number;
  } = {}): { turnId: string; effects: Effect[] } {
    const turnId = opts.turnId ?? this.newTurnId();
    const aw = this.state.turn.awaiting;
    const effects = this.stepCascade(
      this.makeEvent("agent.turn.started", {
        turn_id: turnId,
        phase: opts.phase ?? aw?.phase ?? this.state.phase,
        attempt: opts.attempt ?? aw?.attempt ?? 1,
        awaiting_seq: opts.awaiting_seq ?? aw?.awaiting_seq ?? 1,
        prompt_version: "p1",
        reserved_tokens: opts.reservedTokens ?? this.state.limits.turn_token_reserve,
      }),
    );
    return { turnId, effects };
  }

  decideAndAllow(
    tool: string,
    args: Record<string, unknown>,
    usage = { input_tokens: 100, output_tokens: 20 },
    flags: string[] = [],
  ): { turnId: string; decisionEventId: string; effects: Effect[] } {
    const { turnId } = this.startTurn();
    const decEv = this.makeEvent("agent.decision", {
      turn_id: turnId,
      decision: { tool, args },
      usage,
    });
    const decEffs = this.stepCascade(decEv);
    if (this.state.phase === "stopped") {
      return { turnId, decisionEventId: decEv.id, effects: decEffs };
    }
    const polEffs = this.stepCascade(
      this.makeEvent("policy.allowed", {
        decision_event_id: decEv.id,
        turn_id: turnId,
        tool,
        flags,
      }),
    );
    return { turnId, decisionEventId: decEv.id, effects: [...decEffs, ...polEffs] };
  }

  decideAndReject(
    tool: string,
    args: Record<string, unknown>,
    rule: string,
    detail: string,
    overreach = false,
  ): { turnId: string; decisionEventId: string; effects: Effect[] } {
    const { turnId } = this.startTurn();
    const decEv = this.makeEvent("agent.decision", {
      turn_id: turnId,
      decision: { tool, args },
      usage: { input_tokens: 100, output_tokens: 20 },
    });
    const decEffs = this.stepCascade(decEv);
    const rejCount = this.state.counters.rejections + 1;
    const polEffs = this.stepCascade(
      this.makeEvent("policy.rejected", {
        decision_event_id: decEv.id,
        turn_id: turnId,
        tool,
        rule,
        detail,
        overreach,
        rejections_in_phase: rejCount,
      }),
    );
    return { turnId, decisionEventId: decEv.id, effects: [...decEffs, ...polEffs] };
  }

  workerStart(taskId?: string): Effect[] {
    const tid = taskId ?? this.state.current.worker_task_id!;
    const outboxId = this.outboxByTask.get(tid)!;
    const task = this.state.tasks[tid]!;
    return this.stepCascade(
      this.makeEvent("worker.started", {
        task_id: tid,
        outbox_id: outboxId,
        claim_token: "c".repeat(32),
        sandbox: this.state.sandbox_kind,
        workspace_ref: task.workspace_ref,
        handle: { host_id: "host-1", pgid: 4242, proc_start: "123456" },
        attempt: task.attempt,
      }),
    );
  }

  workerExit(
    reason: "exited" | "timeout" | "killed" | "crashed" | "cancelled",
    taskId?: string,
  ): Effect[] {
    const tid = taskId ?? this.state.current.worker_task_id!;
    const outboxId = this.outboxByTask.get(tid)!;
    return this.stepCascade(
      this.makeEvent("worker.exited", {
        task_id: tid,
        outbox_id: outboxId,
        exit_code: reason === "exited" ? 0 : 1,
        signal: reason === "killed" ? "SIGKILL" : null,
        reason,
        duration_ms: 5000,
        detail: `worker ${reason}`,
      }),
    );
  }

  taskEvidence(opts: {
    taskId?: string;
    scope_ok?: boolean;
    result_commit?: string | null;
    diff_artifact?: string | null;
    out_of_scope?: string[];
  } = {}): Effect[] {
    const tid = opts.taskId ?? this.state.current.worker_task_id!;
    const outboxId = this.outboxByTask.get(tid)!;
    const scopeOk = opts.scope_ok ?? true;
    return this.stepCascade(
      this.makeEvent("task.evidence", {
        task_id: tid,
        outbox_id: outboxId,
        diff_artifact: opts.diff_artifact === undefined ? ARTIFACT_1 : opts.diff_artifact,
        files: [{ path: "src/cart.ts", added: 1, removed: 1 }],
        scope_ok: scopeOk,
        out_of_scope: opts.out_of_scope ?? (scopeOk ? [] : ["package.json"]),
        result_commit: opts.result_commit === undefined ? COMMIT_B : opts.result_commit,
        argv_artifact: null,
        worker_report: null,
      }),
    );
  }

  reviewStart(reviewTaskId?: string): Effect[] {
    const rid = reviewTaskId ?? this.state.current.review_task_id!;
    const r = this.state.tasks[rid]!;
    const exp = r.review_expectation!;
    const outboxId = this.reviewOutboxByTask.get(rid)!;
    return this.stepCascade(
      this.makeEvent("review.started", {
        task_id: rid,
        outbox_id: outboxId,
        target_task_ids: [...exp.target_task_ids],
        mode: exp.mode,
        plan_version: exp.plan_version,
        head: exp.head,
      }),
    );
  }

  reviewPass(reviewTaskId?: string): Effect[] {
    const rid = reviewTaskId ?? this.state.current.review_task_id!;
    const r = this.state.tasks[rid]!;
    const exp = r.review_expectation!;
    const outboxId = this.reviewOutboxByTask.get(rid)!;
    return this.stepCascade(
      this.makeEvent("review.passed", {
        task_id: rid,
        outbox_id: outboxId,
        target_task_ids: [...exp.target_task_ids],
        mode: exp.mode,
        plan_version: exp.plan_version,
        head: exp.head,
        checks: checks(),
      }),
    );
  }

  reviewReject(reviewTaskId?: string): Effect[] {
    const rid = reviewTaskId ?? this.state.current.review_task_id!;
    const r = this.state.tasks[rid]!;
    const exp = r.review_expectation!;
    const outboxId = this.reviewOutboxByTask.get(rid)!;
    return this.stepCascade(
      this.makeEvent("review.rejected", {
        task_id: rid,
        outbox_id: outboxId,
        target_task_ids: [...exp.target_task_ids],
        mode: exp.mode,
        plan_version: exp.plan_version,
        head: exp.head,
        checks: checks(["fresh_clone_tests"]),
        failed: ["fresh_clone_tests"],
        outcome: "checks_failed",
      }),
    );
  }
}

function defaultActor(type: string): string {
  switch (type) {
    case "goal.received":
      return "trigger";
    case "agent.decision":
    case "agent.tool.called":
      return "super-agent";
    case "policy.allowed":
    case "policy.rejected":
      return "policy";
    case "worker.output":
      return "worker:mock";
    case "review.started":
    case "review.passed":
    case "review.rejected":
      return "reviewer";
    case "operator.kill":
      return "operator:operator";
    default:
      return "host";
  }
}
