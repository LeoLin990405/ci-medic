import { expect, it } from "vitest";
import { indepEventHash, indepGenesisHash, indepPayloadSha256 } from "../../helpers/jcs.js";
import type { EventType } from "../../helpers/builders.js";
import { DB_CASE_MS, loadVerifyChain, useC2, type Any } from "../../helpers/c2/store.js";
import type { GoalTx } from "../../../src/orchestration/ports/event-store.js";
import { draft, newId, newTask, receivedDraft } from "../../helpers/c2/builders.js";
import { append, eventRows, makeGoal, sleep } from "../../helpers/c2/workflow.js";

const c2 = useC2();
const rows = (names: string[]) => names.map((row) => ({ row }));
function chainEvents(goalId: string, count: number) {
  const events: Any[] = [];
  for (let i = 1; i <= count; i++) {
    const e: Any = {
      tenant_id: "default", goal_id: goalId, goal_seq: i, id: newId("e"), ts: "2026-11-27T12:00:00.000Z",
      task_id: null, causation_id: i === 1 ? null : events[0]?.id, type: "worker.output", v: 1, actor: "worker:mock",
      payload: { task_id: newTask(), line_no: i, stream: "stdout", text: `line ${i}`, truncated: false, tool_signature: null },
      idem_key: `output:${i}`, prev_hash: i === 1 ? indepGenesisHash(goalId) : events[i - 2].hash,
    };
    e.task_id = e.payload.task_id;
    if (i === 1) {
      e.type = "goal.received";
      e.actor = "trigger";
      e.payload = { source: "api", external_ref: "chain-key-0001" };
      e.task_id = null;
    }
    e.payload_sha256 = indepPayloadSha256(e.payload);
    e.hash = indepEventHash(e);
    events.push(e);
  }
  return events;
}

const CHAIN1 = "C2-CHAIN-01a stored hashes match vectors and independent recomputation";
it.each(rows(["store-vectors", "stored"]))(`Scenario: ${CHAIN1} [$row]`, async ({ row }) => {
  if (row === "store-vectors") {
    const goalId = "g_01JD00000000000000000000G1";
    const ids = ["e_01JD00000000000000000000E1", "e_01JD00000000000000000000E2", "e_01JD00000000000000000000E3"] as const;
    const times = ["2026-11-27T12:00:00.000Z", "2026-11-27T12:00:00.001Z", "2026-11-27T12:00:00.002Z"] as const;
    const drafts = [
      receivedDraft({ externalRef: "stored-vector-0001", requestHash: "c".repeat(64), objective: "Fix a Unicode title 価格" }),
      draft("agent.turn.started", { cause: ids[0], idem: "stored-vector:turn" }),
      draft("agent.tool.called", { cause: ids[1], idem: "stored-vector:tool" }),
    ];
    let previous = indepGenesisHash(goalId);
    const expected = drafts.map((item, index) => {
      const event = {
        ...item, tenant_id: "default", goal_id: goalId, goal_seq: index + 1,
        id: ids[index], ts: times[index], prev_hash: previous, payload_sha256: indepPayloadSha256(item.payload),
      };
      const hash = indepEventHash(event);
      previous = hash;
      return { ...event, hash };
    });
    const ctx = await c2.setup();
    const eventIds = [...ids];
    const eventTimes = [...times];
    ctx.hooks.goalIdGen = () => goalId;
    ctx.hooks.idGen = () => eventIds.shift();
    ctx.hooks.clockOverride = () => eventTimes.shift();
    const created = await ctx.store.createGoal({ draft: drafts[0] }, { max_active: 100 });
    expect(created.goal.id).toBe(goalId);
    const holder = "host-a";
    const lease = await ctx.store.acquireLease(goalId, holder, 60_000);
    expect(lease).not.toBeNull();
    await ctx.store.withGoalTx(goalId, { holder, epoch: lease.epoch }, (tx: GoalTx) => tx.appendEvents(drafts.slice(1)));
    const snapshot = await ctx.store.readSnapshot(goalId);
    expect(snapshot.events).toMatchObject(expected);
    expect(snapshot.head).toEqual({ last_seq: expected.length, last_hash: previous });
    return;
  }
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  const types: EventType[] = ["agent.turn.started", "agent.tool.called", "agent.tool.returned", "agent.decision", "agent.turn.failed", "policy.allowed", "policy.rejected", "task.created", "budget.exhausted", "guard.escalated"];
  await append(g, Array.from({ length: 20 }, (_, i) => draft(types[i % types.length], { cause: g.cause })));
  const events = await eventRows(ctx.store, g.id);
  expect(events).toHaveLength(21);
  for (const [i, event] of events.entries()) {
    expect(indepPayloadSha256(event.payload)).toBe(event.payload_sha256);
    expect(indepEventHash(event)).toBe(event.hash);
    expect(event.prev_hash).toBe(i === 0 ? indepGenesisHash(g.id) : events[i - 1].hash);
  }
}, DB_CASE_MS);

const CHAIN2 = "C2-CHAIN-02a verification outcomes";
it.each(rows(["intact", "payload", "header", "delete", "truncate", "null", "genesis", "prev"]))(`Scenario: ${CHAIN2} [$row]`, async ({ row }) => {
  const verifyChain = await loadVerifyChain();
  const goalId = "g_01JD00000000000000000000C2";
  const events = chainEvents(goalId, 50);
  const originalHead = { last_seq: 50, last_hash: events[49].hash };
  let input = structuredClone(events);
  if (row === "payload") input[16].payload.text += "x";
  if (row === "header") input[16].actor = "worker:claude-code";
  if (row === "delete") input.splice(16, 1);
  if (row === "truncate") input = input.slice(0, 47);
  if (row === "null") input[16].payload = null;
  if (row === "genesis") {
    input[0].prev_hash = indepGenesisHash("g_01JD00000000000000000000C3");
    input[0].hash = indepEventHash(input[0]);
  }
  if (row === "prev") {
    input[16].prev_hash = "f".repeat(64);
    input[16].hash = indepEventHash(input[16]);
  }
  const result = verifyChain(goalId, input, row === "truncate" ? originalHead : row === "intact" ? originalHead : undefined);
  if (row === "intact") expect(result).toMatchObject({ ok: true, length: 50, head: events[49].hash });
  if (row === "payload") expect(result).toMatchObject({ first_bad_seq: 17, reason: "payload_mismatch" });
  if (row === "header") expect(result).toMatchObject({ first_bad_seq: 17, reason: "hash_mismatch" });
  if (row === "delete") expect(result).toMatchObject({ first_bad_seq: 18, reason: "seq_gap" });
  if (row === "null") expect(result).toMatchObject({ first_bad_seq: 17, reason: "null_payload" });
  if (row === "genesis") expect(result).toMatchObject({ first_bad_seq: 1, reason: "genesis_mismatch" });
  if (row === "prev") expect(result).toMatchObject({ first_bad_seq: 17, reason: "prev_mismatch" });
  if (row === "truncate") {
    expect(result.reason).toBe("head_mismatch");
    expect(verifyChain(goalId, input)).toMatchObject({ ok: true, length: 47 });
  }
});

const CHAIN3 = "C2-CHAIN-03a tampering detection boundary";
it.each(rows(["one-row", "delete-middle", "truncate", "full-rewrite"]))(`Scenario: ${CHAIN3} [$row]`, async ({ row }) => {
  const verifyChain = await loadVerifyChain();
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  await append(g, Array.from({ length: 19 }, () => draft("agent.turn.started", { cause: g.cause })));
  const before = await ctx.store.readSnapshot(g.id);
  const external = { last_seq: before.head.last_seq, last_hash: before.head.last_hash };
  if (row === "one-row") await ctx.db.owner.query(`UPDATE events SET payload = jsonb_set(payload, '{detail}', '"tampered"', true) WHERE goal_id = '${g.id}' AND goal_seq = 17`);
  if (row === "delete-middle") await ctx.db.owner.query(`DELETE FROM events WHERE goal_id = '${g.id}' AND goal_seq = 17`);
  if (row === "truncate") {
    const newHead = before.events[before.events.length - 4];
    await ctx.db.owner.query(`DELETE FROM events WHERE goal_id = '${g.id}' AND goal_seq > ${newHead.goal_seq}`);
    await ctx.db.owner.query(`UPDATE goals SET last_seq = ${newHead.goal_seq}, last_hash = '${newHead.hash}' WHERE id = '${g.id}'`);
  }
  if (row === "full-rewrite") {
    const changed = structuredClone(before.events);
    changed[16].payload.detail = "tampered";
    for (let i = 16; i < changed.length; i++) {
      const event = changed[i];
      if (i === 16) event.payload_sha256 = indepPayloadSha256(event.payload);
      event.prev_hash = i === 0 ? indepGenesisHash(g.id) : changed[i - 1].hash;
      event.hash = indepEventHash(event);
      await ctx.db.owner.query(`UPDATE events SET payload_sha256 = '${event.payload_sha256}', prev_hash = '${event.prev_hash}', hash = '${event.hash}' WHERE goal_id = '${g.id}' AND goal_seq = ${event.goal_seq}`);
    }
    await ctx.db.owner.query(`UPDATE events SET payload = '${JSON.stringify(changed[16].payload).replace(/'/g, "''")}' WHERE goal_id = '${g.id}' AND goal_seq = 17`);
    const last = changed.at(-1);
    await ctx.db.owner.query(`UPDATE goals SET last_hash = '${last.hash}' WHERE id = '${g.id}'`);
  }
  const snapshot = await ctx.store.readSnapshot(g.id);
  const same = verifyChain(g.id, snapshot.events, snapshot.head);
  const anchored = verifyChain(g.id, snapshot.events, external);
  if (row === "one-row") expect(same).toMatchObject({ ok: false, first_bad_seq: 17 });
  if (row === "delete-middle") expect(same).toMatchObject({ ok: false, reason: "seq_gap" });
  if (row === "truncate" || row === "full-rewrite") expect(same.ok).toBe(true);
  expect(anchored.ok).toBe(false);
  if (row === "truncate" || row === "full-rewrite") expect(anchored.reason).toBe("head_mismatch");
}, DB_CASE_MS);

it("Scenario: C2-CHAIN-04a snapshot stable under concurrent appends", async () => {
  const verifyChain = await loadVerifyChain();
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  for (let i = 0; i < 12; i++) await append(g, Array.from({ length: 100 }, () => draft("agent.turn.started", { cause: g.cause })));
  let active = true;
  const writer = (async () => {
    for (let i = 0; i < 20 && active; i++) {
      await append(g, [draft("agent.turn.started", { cause: g.cause })]);
      await sleep(2);
    }
  })();
  const snapshot = await ctx.store.readSnapshot(g.id);
  active = false;
  await writer;
  const result = verifyChain(g.id, snapshot.events, snapshot.head);
  expect(result).toMatchObject({ ok: true, length: snapshot.head.last_seq });
  expect(snapshot.events.length).toBeGreaterThanOrEqual(1201);
}, 120000);
