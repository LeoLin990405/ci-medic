// R30-04: strict task/role/claims_exhausted/wall_ts binding on R22/R40 outbox.dead compensation.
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

function makeChainedTrace(goalId: string, specs: Array<{ type: string; payload: Record<string, unknown>; ts?: string }>): Record<string, unknown>[] {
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
      idem_key: `${ev.type}:${seq}`,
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

function deadPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...(EVENT_PAYLOAD["outbox.dead"]() as Record<string, unknown>), ...overrides };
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

function crashedExited(taskId = ID.task): Record<string, unknown> {
  return {
    ...(EVENT_PAYLOAD["worker.exited"]() as Record<string, unknown>),
    task_id: taskId,
    reason: "crashed",
    exit_code: null,
    signal: null,
  };
}

function workerExec(taskId: string, wallTs: string | undefined): ProcessLifecycleEntry[] {
  return [
    { kind: "notified", role: "worker", goal_id: ID.goal, task_id: taskId, outbox_id: ID.outbox, pgid: 4242, ...(wallTs ? { wall_ts: wallTs } : {}) },
    { kind: "start", role: "worker", goal_id: ID.goal, task_id: taskId, outbox_id: ID.outbox, pgid: 4242, argv: ["node", "mock-worker.mjs"], ...(wallTs ? { wall_ts: wallTs } : {}) },
    { kind: "exit", role: "worker", goal_id: ID.goal, task_id: taskId, outbox_id: ID.outbox, pgid: 4242, source: "process", exit_code: 0, ...(wallTs ? { wall_ts: wallTs } : {}) },
    { kind: "exit", role: "worker", goal_id: ID.goal, task_id: taskId, outbox_id: ID.outbox, pgid: 4242, source: "supervisor", exit_code: null, ...(wallTs ? { wall_ts: wallTs } : {}) },
  ];
}

function baseTrace(deadOverrides: Record<string, unknown> = {}): Record<string, unknown>[] {
  return makeChainedTrace(ID.goal, [
    { type: "goal.received", payload: receivedPayload() },
    { type: "task.created", payload: EVENT_PAYLOAD["task.created"]() as Record<string, unknown> },
    { type: "outbox.enqueued", payload: EVENT_PAYLOAD["outbox.enqueued"]() as Record<string, unknown> },
    { type: "outbox.dead", payload: deadPayload(deadOverrides), ts: DEAD_TS },
    { type: "outbox.enqueued", payload: stopWorkerForTask(ID.task), ts: DEAD_TS },
    { type: "worker.exited", payload: crashedExited(), ts: DEAD_TS },
    { type: "goal.stopped", payload: { reason: "untrusted_instruction", summary: "blocked", side_effects: [] } },
  ]);
}

describe("R30-04: strict R22/R40 causal binding", () => {
  it("wrong exec task_id on otherwise valid compensation => corrupt_observation", () => {
    const trace = baseTrace();
    const chain = verifyEventHashChain(trace, undefined, ID.goal);
    expect(chain.ok).toBe(true);
    const res = inspectProcessesExitedFromRecords(workerExec(ID.goal2, PRE_TS), trace, ID.goal);
    expect(res.status).toBe("corrupt_observation");
  });

  it("non-claims_exhausted dead-letter reason => corrupt_observation", () => {
    const trace = baseTrace({ error_code: "transient_failure" });
    const res = inspectProcessesExitedFromRecords(workerExec(ID.task, PRE_TS), trace, ID.goal);
    expect(res.status).toBe("corrupt_observation");
  });

  it("missing wall_ts on lifecycle exec => corrupt_observation", () => {
    const trace = baseTrace();
    const res = inspectProcessesExitedFromRecords(workerExec(ID.task, undefined), trace, ID.goal);
    expect(res.status).toBe("corrupt_observation");
  });
});