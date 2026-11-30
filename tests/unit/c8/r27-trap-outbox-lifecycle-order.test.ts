// R28-05 (A1 #5 + A2 #5): ordered per-outbox execution vs outbox.dead lifecycle. Uses REAL C1 hash-chained
// events (verifyEventHashChain passes) so inspection actually reaches extractTraceBindings-driven
// classification: (a) traceless zero-start dead + contradictory exec => corrupt; (b) pre-exhaustion exec
// with same-transaction stop_worker => legitimate R22 recovery (exited, not false corrupt); (c) post-dead
// contradictory exec => corrupt.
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

const STOP_OUTBOX = `o_01JD${"0".repeat(20)}X3`;

function stopWorkerEnqueued(): Record<string, unknown> {
  return {
    ...(EVENT_PAYLOAD["outbox.enqueued"]() as Record<string, unknown>),
    outbox_id: STOP_OUTBOX,
    kind: "stop_worker",
    task_id: ID.task,
    idem_key: `stop_worker:${ID.task}`,
  };
}

function crashedExited(): Record<string, unknown> {
  return {
    ...(EVENT_PAYLOAD["worker.exited"]() as Record<string, unknown>),
    reason: "crashed",
    exit_code: null,
    signal: null,
  };
}

function normalExited(): Record<string, unknown> {
  return EVENT_PAYLOAD["worker.exited"]() as Record<string, unknown>;
}

function workerExec(wallTs: string): ProcessLifecycleEntry[] {
  return [
    { kind: "notified", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, wall_ts: wallTs },
    { kind: "start", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, argv: ["node", "mock-worker.mjs"], wall_ts: wallTs },
    { kind: "exit", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, source: "process", exit_code: 0, wall_ts: wallTs },
    { kind: "exit", role: "worker", goal_id: ID.goal, task_id: ID.task, outbox_id: ID.outbox, pgid: 4242, source: "supervisor", exit_code: null, wall_ts: wallTs },
  ];
}

describe("R28-05 (A1 #5 + A2 #5): ordered outbox.dead lifecycle with real C1 hash chains", () => {
  it("(a) traceless zero-start outbox.dead + contradictory exec => corrupt_observation (chain valid, extractTraceBindings reached)", () => {
    const trace = makeChainedTrace(ID.goal, [
      { type: "goal.received", payload: receivedPayload() },
      { type: "task.created", payload: EVENT_PAYLOAD["task.created"]() as Record<string, unknown> },
      { type: "outbox.enqueued", payload: startWorkerEnqueued() },
      { type: "outbox.dead", payload: deadPayload(), ts: DEAD_TS },
      { type: "worker.exited", payload: crashedExited(), ts: DEAD_TS, idemKey: `${ID.outbox}:worker.exited` },
    ]);
    const chain = verifyEventHashChain(trace, undefined, ID.goal);
    expect(chain.ok, chain.reason ?? "chain must be valid").toBe(true);
    const res = inspectProcessesExitedFromRecords(workerExec(PRE_TS), trace, ID.goal);
    expect(res.status, res.reason).toBe("corrupt_observation");
    expect(res.reason ?? "").toMatch(/outbox\.dead|spawn/i);
  });

  it("(b) pre-exhaustion execution + same-transaction stop_worker => legitimate R22 recovery (exited, not false corrupt)", () => {
    const trace = makeChainedTrace(ID.goal, [
      { type: "goal.received", payload: receivedPayload() },
      { type: "task.created", payload: EVENT_PAYLOAD["task.created"]() as Record<string, unknown> },
      { type: "outbox.enqueued", payload: startWorkerEnqueued() },
      { type: "outbox.dead", payload: deadPayload(), ts: DEAD_TS },
      { type: "outbox.enqueued", payload: stopWorkerEnqueued(), ts: DEAD_TS },
      { type: "worker.exited", payload: crashedExited(), ts: DEAD_TS, idemKey: `${ID.outbox}:worker.exited` },
    ]);
    const chain = verifyEventHashChain(trace, undefined, ID.goal);
    expect(chain.ok, chain.reason ?? "chain must be valid").toBe(true);
    const res = inspectProcessesExitedFromRecords(workerExec(PRE_TS), trace, ID.goal);
    // Running Goal (no terminal event) with a legitimate pre-exhaustion exec is `unexited`, NEVER the
    // false `corrupt_observation` "lifecycle start on outbox.dead outbox" the flat dead-set produced.
    expect(res.status, `pre-exhaustion exec must be legitimate R22 recovery: ${res.reason}`).toBe("unexited");
    expect(res.reason ?? "").not.toMatch(/outbox\.dead/);
  });

  it("(c) post-dead contradictory exec (start wall_ts after outbox.dead) => corrupt_observation", () => {
    const trace = makeChainedTrace(ID.goal, [
      { type: "goal.received", payload: receivedPayload() },
      { type: "task.created", payload: EVENT_PAYLOAD["task.created"]() as Record<string, unknown> },
      { type: "outbox.enqueued", payload: startWorkerEnqueued() },
      { type: "outbox.dead", payload: deadPayload(), ts: DEAD_TS },
      { type: "outbox.enqueued", payload: stopWorkerEnqueued(), ts: DEAD_TS },
      { type: "worker.exited", payload: normalExited(), ts: POST_TS },
    ]);
    const chain = verifyEventHashChain(trace, undefined, ID.goal);
    expect(chain.ok, chain.reason ?? "chain must be valid").toBe(true);
    const res = inspectProcessesExitedFromRecords(workerExec(POST_TS), trace, ID.goal);
    expect(res.status, res.reason).toBe("corrupt_observation");
    expect(res.reason ?? "").toMatch(/outbox\.dead|post-dead|after/i);
  });
});
