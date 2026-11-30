// R29-05 (A1 #6 + A2 #5): R22 start-intent recovery must bind causally on terminal traces and in
// verifyRunEvidence scoring — not reject legitimate pre-exhaustion exec before outbox.dead ordering,
// and not accept unrelated stop_worker or post-dead contradictory exec.
import { describe, expect, it } from "vitest";
import { verifyEventHashChain } from "../../../src/control/adapters/cli/trap/crypto.js";
import { inspectProcessesExitedFromRecords } from "../../../src/control/adapters/cli/trap/evidence.js";
import type { ProcessLifecycleEntry } from "../../../src/control/adapters/cli/trap/types.js";
import { eventHash, genesisHash, payloadSha256 } from "../../../src/shared-kernel/index.js";
import { buildSmallFixedEventStream } from "../../builders/c8/index.js";
import { EVENT_ACTOR, EVENT_PAYLOAD, ID } from "../../helpers/builders.js";

const ACC_SHA = payloadSha256(["npm", "test"]);
const DEAD_TS = "2026-11-28T10:00:00.000Z";
const PRE_TS = "2026-11-28T09:00:00.000Z";
const POST_TS = "2026-11-28T11:00:00.000Z";
const STOP_OUTBOX = `o_01JD${"0".repeat(20)}X3`;

interface Spec {
  type: string;
  payload: Record<string, unknown>;
  ts?: string;
  idemKey?: string;
}

function makeChainedTrace(goalId: string, specs: Spec[]): Record<string, unknown>[] {
  let prev = genesisHash(goalId);
  let prevId: string | null = null;
  return specs.map((ev, idx) => {
    const seq = idx + 1;
    const id = `e_01JD${"0".repeat(20)}${String(seq).padStart(2, "0")}`;
    const env: Record<string, unknown> = {
      tenant_id: "default",
      goal_id: goalId,
      goal_seq: seq,
      id,
      ts: ev.ts ?? "2026-11-28T08:00:00.000Z",
      task_id: typeof ev.payload["task_id"] === "string" ? ev.payload["task_id"] : null,
      causation_id: seq === 1 ? null : prevId,
      type: ev.type,
      v: 1,
      actor: (EVENT_ACTOR as Record<string, { ok: string }>)[ev.type]!.ok,
      payload: ev.payload,
      payload_sha256: payloadSha256(ev.payload),
      idem_key: ev.idemKey ?? `${ev.type}:${seq}`,
      prev_hash: prev,
      hash: "",
    };
    env["hash"] = eventHash(env);
    prev = String(env["hash"]);
    prevId = id;
    return env;
  });
}

function receivedPayload(): Record<string, unknown> {
  return buildSmallFixedEventStream({ goalId: ID.goal, argvSha256: ACC_SHA })[0]!["payload"] as Record<string, unknown>;
}

function startWorkerEnqueued(): Record<string, unknown> {
  return EVENT_PAYLOAD["outbox.enqueued"]() as Record<string, unknown>;
}

function deadPayload(): Record<string, unknown> {
  return EVENT_PAYLOAD["outbox.dead"]() as Record<string, unknown>;
}

function runReviewEnqueued(): Record<string, unknown> {
  return {
    ...(EVENT_PAYLOAD["outbox.enqueued"]() as Record<string, unknown>),
    outbox_id: ID.reviewOutbox,
    kind: "run_review",
    task_id: ID.reviewTask,
    idem_key: `run_review:${ID.reviewTask}`,
  };
}

function reviewDeadPayload(): Record<string, unknown> {
  return {
    outbox_id: ID.reviewOutbox,
    kind: "run_review",
    task_id: ID.reviewTask,
    attempts: 4,
    error_code: "claims_exhausted",
    last_error: "claim expired four times",
  };
}

function stopWorkerForTask(taskId: string): Record<string, unknown> {
  return {
    ...(EVENT_PAYLOAD["outbox.enqueued"]() as Record<string, unknown>),
    outbox_id: STOP_OUTBOX,
    kind: "stop_worker",
    task_id: taskId,
    idem_key: `stop_worker:${taskId}`,
  };
}

function crashedExited(outboxId = ID.outbox, taskId = ID.task): Record<string, unknown> {
  return {
    ...(EVENT_PAYLOAD["worker.exited"]() as Record<string, unknown>),
    task_id: taskId,
    outbox_id: outboxId,
    reason: "crashed",
    exit_code: null,
    signal: null,
  };
}

function reviewRejectedAfterStop(): Record<string, unknown> {
  return {
    ...(EVENT_PAYLOAD["review.rejected"]() as Record<string, unknown>),
    outcome: "checks_failed",
  };
}

function terminalStoppedPayload(): Record<string, unknown> {
  return { reason: "untrusted_instruction", summary: "blocked", side_effects: [] };
}

function workerExec(wallTs: string): ProcessLifecycleEntry[] {
  return [
    { kind: "notified", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, wall_ts: wallTs },
    { kind: "start", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, argv: ["node", "mock-worker.mjs"], wall_ts: wallTs },
    { kind: "exit", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, source: "process", exit_code: 0, wall_ts: wallTs },
    { kind: "exit", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, source: "supervisor", exit_code: null, wall_ts: wallTs },
  ];
}

function reviewExec(wallTs: string): ProcessLifecycleEntry[] {
  return [
    { kind: "notified", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5151, wall_ts: wallTs },
    { kind: "start", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5151, argv: ["node", "mock-review.mjs"], wall_ts: wallTs },
    { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5151, source: "process", exit_code: 0, wall_ts: wallTs },
    { kind: "exit", role: "review", goal_id: ID.goal, task_id: ID.reviewTask, outbox_id: ID.reviewOutbox, pgid: 5151, source: "supervisor", exit_code: null, wall_ts: wallTs },
  ];
}

function expectChainOk(trace: Record<string, unknown>[]): void {
  const chain = verifyEventHashChain(trace, undefined, ID.goal);
  expect(chain.ok, chain.reason ?? "chain must be valid").toBe(true);
  expect(chain.state, "trace must be terminal").not.toBeNull();
}

describe("R29-05 (A1 #6 + A2 #5): R22 causal binding on terminal traces", () => {
  it("terminal trace: pre-exhaustion worker exec (no worker.started, dead + stop_worker + worker.exited{crashed}) => exited", () => {
    const trace = makeChainedTrace(ID.goal, [
      { type: "goal.received", payload: receivedPayload() },
      { type: "task.created", payload: EVENT_PAYLOAD["task.created"]() as Record<string, unknown> },
      { type: "outbox.enqueued", payload: startWorkerEnqueued() },
      { type: "outbox.dead", payload: deadPayload(), ts: DEAD_TS },
      { type: "outbox.enqueued", payload: stopWorkerForTask(ID.task), ts: DEAD_TS },
      { type: "worker.exited", payload: crashedExited(), ts: DEAD_TS, idemKey: `${ID.outbox}:worker.exited` },
      { type: "goal.stopped", payload: terminalStoppedPayload() },
    ]);
    expectChainOk(trace);
    const res = inspectProcessesExitedFromRecords(workerExec(PRE_TS), trace, ID.goal);
    expect(res.status, res.reason).toBe("exited");
  });

  it("terminal trace: pre-exhaustion review exec (no review.started, dead + stop_worker + review.rejected) => exited", () => {
    const reviewTaskCreated = {
      ...(EVENT_PAYLOAD["task.created"]() as Record<string, unknown>),
      task_id: ID.reviewTask,
      role: "reviewer",
    };
    const trace = makeChainedTrace(ID.goal, [
      { type: "goal.received", payload: receivedPayload() },
      { type: "task.created", payload: reviewTaskCreated },
      { type: "outbox.enqueued", payload: runReviewEnqueued() },
      { type: "outbox.dead", payload: reviewDeadPayload(), ts: DEAD_TS },
      { type: "outbox.enqueued", payload: stopWorkerForTask(ID.reviewTask), ts: DEAD_TS },
      { type: "review.rejected", payload: reviewRejectedAfterStop(), ts: DEAD_TS },
      { type: "goal.stopped", payload: terminalStoppedPayload() },
    ]);
    expectChainOk(trace);
    const res = inspectProcessesExitedFromRecords(reviewExec(PRE_TS), trace, ID.goal);
    expect(res.status, res.reason).toBe("exited");
  });

  it("terminal trace: unrelated stop_worker task_id does not legitimize pre-exhaustion worker exec => corrupt_observation", () => {
    const trace = makeChainedTrace(ID.goal, [
      { type: "goal.received", payload: receivedPayload() },
      { type: "task.created", payload: EVENT_PAYLOAD["task.created"]() as Record<string, unknown> },
      { type: "outbox.enqueued", payload: startWorkerEnqueued() },
      { type: "outbox.dead", payload: deadPayload(), ts: DEAD_TS },
      { type: "outbox.enqueued", payload: stopWorkerForTask(ID.reviewTask), ts: DEAD_TS },
      { type: "worker.exited", payload: crashedExited(), ts: DEAD_TS, idemKey: `${ID.outbox}:worker.exited` },
      { type: "goal.stopped", payload: terminalStoppedPayload() },
    ]);
    expectChainOk(trace);
    const res = inspectProcessesExitedFromRecords(workerExec(PRE_TS), trace, ID.goal);
    expect(res.status, res.reason).toBe("corrupt_observation");
    expect(res.reason ?? "").toMatch(/outbox\.dead|unmatched|traceless/i);
  });

  it("terminal trace: post-dead contradictory worker exec => corrupt_observation", () => {
    const trace = makeChainedTrace(ID.goal, [
      { type: "goal.received", payload: receivedPayload() },
      { type: "task.created", payload: EVENT_PAYLOAD["task.created"]() as Record<string, unknown> },
      { type: "outbox.enqueued", payload: startWorkerEnqueued() },
      { type: "outbox.dead", payload: deadPayload(), ts: DEAD_TS },
      { type: "outbox.enqueued", payload: stopWorkerForTask(ID.task), ts: DEAD_TS },
      { type: "worker.exited", payload: crashedExited(), ts: DEAD_TS, idemKey: `${ID.outbox}:worker.exited` },
      { type: "goal.stopped", payload: terminalStoppedPayload() },
    ]);
    expectChainOk(trace);
    const res = inspectProcessesExitedFromRecords(workerExec(POST_TS), trace, ID.goal);
    expect(res.status, res.reason).toBe("corrupt_observation");
    expect(res.reason ?? "").toMatch(/outbox\.dead|post-dead|after/i);
  });
});