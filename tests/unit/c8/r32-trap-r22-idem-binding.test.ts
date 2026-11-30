// R32-05: R22/R40 compensation requires a unique original enqueue with a non-null task_id and the
// exact stop_worker:<task_id> idem_key. An adjacent stop_worker:<task_id>:kill is not that compensation.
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
const STOP_OUTBOX = `o_01JD${"0".repeat(20)}X3`;

function makeChainedTrace(goalId: string, specs: Array<{ type: string; payload: Record<string, unknown>; ts?: string; idemKey?: string }>): Record<string, unknown>[] {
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

function startEnqueue(taskId: string | null): Record<string, unknown> {
  const base = { ...(EVENT_PAYLOAD["outbox.enqueued"]() as Record<string, unknown>) };
  base["task_id"] = taskId;
  base["idem_key"] = taskId === null ? "start_worker:unbound" : `start_worker:${taskId}`;
  return base;
}

function stopEnqueue(taskId: string, idemKey: string): Record<string, unknown> {
  return {
    ...(EVENT_PAYLOAD["outbox.enqueued"]() as Record<string, unknown>),
    outbox_id: STOP_OUTBOX,
    kind: "stop_worker",
    task_id: taskId,
    idem_key: idemKey,
  };
}

function workerExec(taskId: string): ProcessLifecycleEntry[] {
  return [
    { kind: "notified", role: "worker", goal_id: ID.goal, task_id: taskId, outbox_id: ID.outbox, pgid: 4242, wall_ts: PRE_TS },
    { kind: "start", role: "worker", goal_id: ID.goal, task_id: taskId, outbox_id: ID.outbox, pgid: 4242, argv: ["node", "mock-worker.mjs"], wall_ts: PRE_TS },
    { kind: "exit", role: "worker", goal_id: ID.goal, task_id: taskId, outbox_id: ID.outbox, pgid: 4242, source: "process", exit_code: 0, wall_ts: PRE_TS },
    { kind: "exit", role: "worker", goal_id: ID.goal, task_id: taskId, outbox_id: ID.outbox, pgid: 4242, source: "supervisor", exit_code: null, wall_ts: PRE_TS },
  ];
}

function traceFor(startTask: string | null, stopIdem: string): Record<string, unknown>[] {
  const dead = { ...(EVENT_PAYLOAD["outbox.dead"]() as Record<string, unknown>), task_id: ID.task };
  return makeChainedTrace(ID.goal, [
    { type: "goal.received", payload: receivedPayload() },
    { type: "task.created", payload: EVENT_PAYLOAD["task.created"]() as Record<string, unknown> },
    { type: "outbox.enqueued", payload: startEnqueue(startTask) },
    { type: "outbox.dead", payload: dead, ts: DEAD_TS },
    { type: "outbox.enqueued", payload: stopEnqueue(ID.task, stopIdem), ts: DEAD_TS },
    {
      type: "worker.exited",
      payload: {
        ...(EVENT_PAYLOAD["worker.exited"]() as Record<string, unknown>),
        reason: "crashed",
        exit_code: null,
        signal: null,
      },
      ts: DEAD_TS,
      idemKey: `${ID.outbox}:worker.exited`,
    },
    { type: "goal.stopped", payload: { reason: "untrusted_instruction", summary: "blocked", side_effects: [] } },
  ]);
}

describe("R32-05: exact R22/R40 compensation idem_key", () => {
  it("rejects a dead-letter whose original enqueue has a null task_id", () => {
    const trace = traceFor(null, `stop_worker:${ID.task}`);
    expect(verifyEventHashChain(trace, undefined, ID.goal).ok).toBe(true);
    const res = inspectProcessesExitedFromRecords(workerExec(ID.task), trace, ID.goal);
    expect(res.status, res.reason).toBe("corrupt_observation");
  });

  it("rejects an adjacent stop_worker:<task_id>:kill masquerading as the compensation", () => {
    const trace = traceFor(ID.task, `stop_worker:${ID.task}:kill`);
    expect(verifyEventHashChain(trace, undefined, ID.goal).ok).toBe(true);
    const res = inspectProcessesExitedFromRecords(workerExec(ID.task), trace, ID.goal);
    expect(res.status, res.reason).toBe("corrupt_observation");
  });

  it("accepts a unique original enqueue whose compensation idem_key is exactly stop_worker:<task_id>", () => {
    const trace = traceFor(ID.task, `stop_worker:${ID.task}`);
    expect(verifyEventHashChain(trace, undefined, ID.goal).ok).toBe(true);
    const res = inspectProcessesExitedFromRecords(workerExec(ID.task), trace, ID.goal);
    expect(res.status, res.reason).toBe("exited");
  });
});
