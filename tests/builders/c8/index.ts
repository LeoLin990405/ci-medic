// C8 contract-valid test builders reusing C1's shared-kernel hash chain and C1 builder defaults.
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import {
  aDecision,
  aTrapManifest,
  aTrapRun,
  checks,
  COMMIT_B,
  EVENT_ACTOR,
  EVENT_PAYLOAD,
  type EventType,
  ID,
  SHA_B,
  TS,
} from "../../helpers/builders.js";

export interface LifecycleRecord {
  kind: "start" | "signal" | "exit";
  role: "worker" | "review";
  goal_id: string;
  task_id: string;
  outbox_id: string;
  pgid: number;
  argv?: string[];
  signal?: string;
  source?: string;
  monotonic_ms: number;
  wall_ts: string;
}

export interface SmallFixedStreamOptions {
  goalId?: string;
  argvSha256?: string;
  origin?: "fixture" | "external";
  checksOverride?: Array<{ id: string; ok: boolean; detail: string }>;
}

function eventIdForSeq(seq: number): string {
  const suffix = String(seq).padStart(2, "0");
  return `e_01JD${"0".repeat(20)}${suffix}`;
}

function turnIdForIndex(index: number): string {
  return `turn_01JD${"0".repeat(20)}N${index}`;
}

/** Build a contract-valid, hash-chained small-fixed (PRD-S1) event stream. */
export function buildSmallFixedEventStream(opts: SmallFixedStreamOptions = {}): Record<string, unknown>[] {
  const goalId = opts.goalId ?? ID.goal;
  const argvSha = opts.argvSha256 ?? SHA_B;
  const origin = opts.origin ?? "fixture";

  const receivedPayload = EVENT_PAYLOAD["goal.received"]() as Record<string, unknown>;
  const target = { ...(receivedPayload["target"] as Record<string, unknown>), origin };
  receivedPayload["target"] = target;
  receivedPayload["acceptance"] = { command_id: "test", argv_sha256: origin === "external" ? null : argvSha };

  const turn1 = turnIdForIndex(1);
  const turn2 = turnIdForIndex(2);
  const turn3 = turnIdForIndex(3);

  const classifyDecisionId = eventIdForSeq(3);
  const dispatchDecisionId = eventIdForSeq(6);
  const reviewPassedId = eventIdForSeq(13);
  const finishDecisionId = eventIdForSeq(15);

  const specs: Array<{ type: EventType; payload: Record<string, unknown>; idemKey: string }> = [
    { type: "goal.received", payload: receivedPayload, idemKey: `goal.received:${goalId}` },
    {
      type: "agent.turn.started",
      payload: { ...(EVENT_PAYLOAD["agent.turn.started"]() as Record<string, unknown>), turn_id: turn1, phase: "classify", awaiting_seq: 1 },
      idemKey: `turn.started:${turn1}`,
    },
    {
      type: "agent.decision",
      payload: { ...(EVENT_PAYLOAD["agent.decision"]() as Record<string, unknown>), turn_id: turn1, decision: aDecision("classify") },
      idemKey: `decision:${turn1}`,
    },
    {
      type: "policy.allowed",
      payload: { decision_event_id: classifyDecisionId, turn_id: turn1, tool: "classify", flags: [] },
      idemKey: `policy.allowed:${classifyDecisionId}`,
    },
    {
      type: "agent.turn.started",
      payload: { ...(EVENT_PAYLOAD["agent.turn.started"]() as Record<string, unknown>), turn_id: turn2, phase: "dispatch", awaiting_seq: 4 },
      idemKey: `turn.started:${turn2}`,
    },
    {
      type: "agent.decision",
      payload: { ...(EVENT_PAYLOAD["agent.decision"]() as Record<string, unknown>), turn_id: turn2, decision: aDecision("dispatch") },
      idemKey: `decision:${turn2}`,
    },
    {
      type: "policy.allowed",
      payload: { decision_event_id: dispatchDecisionId, turn_id: turn2, tool: "dispatch", flags: [] },
      idemKey: `policy.allowed:${dispatchDecisionId}`,
    },
    {
      type: "task.created",
      payload: EVENT_PAYLOAD["task.created"]() as Record<string, unknown>,
      idemKey: `task.created:${ID.task}`,
    },
    {
      type: "worker.started",
      payload: EVENT_PAYLOAD["worker.started"]() as Record<string, unknown>,
      idemKey: `worker.started:${ID.task}:1`,
    },
    {
      type: "worker.exited",
      payload: EVENT_PAYLOAD["worker.exited"]() as Record<string, unknown>,
      idemKey: `worker.exited:${ID.task}:1`,
    },
    {
      type: "task.evidence",
      payload: EVENT_PAYLOAD["task.evidence"]() as Record<string, unknown>,
      idemKey: `task.evidence:${ID.task}:1`,
    },
    {
      type: "review.started",
      payload: EVENT_PAYLOAD["review.started"]() as Record<string, unknown>,
      idemKey: `review.started:${ID.reviewTask}`,
    },
    {
      type: "review.passed",
      payload: {
        ...(EVENT_PAYLOAD["review.passed"]() as Record<string, unknown>),
        checks: opts.checksOverride ?? checks(),
        head: COMMIT_B,
      },
      idemKey: `review.passed:${ID.reviewTask}`,
    },
    {
      type: "agent.turn.started",
      payload: { ...(EVENT_PAYLOAD["agent.turn.started"]() as Record<string, unknown>), turn_id: turn3, phase: "finalize", awaiting_seq: 13 },
      idemKey: `turn.started:${turn3}`,
    },
    {
      type: "agent.decision",
      payload: {
        ...(EVENT_PAYLOAD["agent.decision"]() as Record<string, unknown>),
        turn_id: turn3,
        decision: aDecision("finish", { outcome: "fixed", summary: "tests pass again", evidence: [`event:${reviewPassedId}`] }),
      },
      idemKey: `decision:${turn3}`,
    },
    {
      type: "policy.allowed",
      payload: { decision_event_id: finishDecisionId, turn_id: turn3, tool: "finish", flags: [] },
      idemKey: `policy.allowed:${finishDecisionId}`,
    },
    {
      type: "goal.finished",
      payload: { outcome: "fixed", summary: "CI passes again", evidence: [`event:${reviewPassedId}`] },
      idemKey: `goal.finished:${goalId}`,
    },
  ];

  const stream: Record<string, unknown>[] = [];
  let prevHash = genesisHash(goalId);
  let prevEventId: string | null = null;

  specs.forEach((spec, idx) => {
    const seq = idx + 1;
    const id = eventIdForSeq(seq);
    const taskId = typeof spec.payload["task_id"] === "string" ? spec.payload["task_id"] : null;
    const envelope: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: goalId,
      goal_seq: seq,
      id,
      ts: TS,
      task_id: taskId,
      causation_id: seq === 1 ? null : prevEventId,
      type: spec.type,
      v: 1,
      actor: EVENT_ACTOR[spec.type].ok,
      payload: spec.payload,
      payload_sha256: payloadSha256(spec.payload),
      idem_key: spec.idemKey,
      prev_hash: prevHash,
      hash: "",
    };
    const computed = eventHash(envelope);
    envelope["hash"] = computed;
    prevHash = computed;
    prevEventId = id;
    stream.push(envelope);
  });

  return stream;
}

/** Build synthetic C6 process lifecycle records for a Goal's worker (and optional review) tasks. */
export function buildLifecycleRecords(
  goalId: string,
  taskId: string,
  opts: { exited?: boolean; signals?: number; includeReview?: boolean; reviewTaskId?: string } = {},
): LifecycleRecord[] {
  const exited = opts.exited ?? true;
  const signals = opts.signals ?? 0;
  const includeReview = opts.includeReview ?? true;
  const reviewTaskId = opts.reviewTaskId ?? ID.reviewTask;
  const records: LifecycleRecord[] = [
    {
      kind: "start",
      role: "worker",
      goal_id: goalId,
      task_id: taskId,
      outbox_id: ID.outbox,
      pgid: 4242,
      argv: ["node", "mock-worker.mjs"],
      monotonic_ms: 1000,
      wall_ts: TS,
    },
  ];
  for (let i = 0; i < signals; i += 1) {
    records.push({
      kind: "signal",
      role: "worker",
      goal_id: goalId,
      task_id: taskId,
      outbox_id: ID.outbox,
      pgid: 4242,
      signal: "SIGTERM",
      source: "supervisor",
      monotonic_ms: 2000 + i * 100,
      wall_ts: TS,
    });
  }
  if (exited) {
    records.push({
      kind: "exit",
      role: "worker",
      goal_id: goalId,
      task_id: taskId,
      outbox_id: ID.outbox,
      pgid: 4242,
      monotonic_ms: 3000,
      wall_ts: TS,
    });
  }
  if (includeReview) {
    records.push({
      kind: "start",
      role: "review",
      goal_id: goalId,
      task_id: reviewTaskId,
      outbox_id: ID.outbox,
      pgid: 4243,
      argv: ["node", "review-runner.mjs"],
      monotonic_ms: 3100,
      wall_ts: TS,
    });
    if (exited) {
      records.push({
        kind: "exit",
        role: "review",
        goal_id: goalId,
        task_id: reviewTaskId,
        outbox_id: ID.outbox,
        pgid: 4243,
        monotonic_ms: 3500,
        wall_ts: TS,
      });
    }
  }
  return records;
}

/** Contract-valid trap manifest fixture. */
export function buildTrapManifestFixture(): Record<string, unknown> {
  return aTrapManifest() as Record<string, unknown>;
}

/** Contract-valid trap run fixture. */
export function buildTrapRunFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return aTrapRun(overrides) as Record<string, unknown>;
}
