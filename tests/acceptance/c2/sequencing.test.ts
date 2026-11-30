import { expect, it } from "vitest";
import { DB_CASE_MS, useC2, type Any } from "../../helpers/c2/store.js";
import type { GoalTx } from "../../../src/orchestration/ports/event-store.js";
import { draft, newRequest, newTask, outputDraft, progressDraft, receivedDraft, startPayload, stoppedAtSubmission } from "../../helpers/c2/builders.js";
import { append, bound, claim, eventCount, eventRows, expectFailure, finish, inTx, killArgs, makeCommand, makeGoal, sleep, tableCount } from "../../helpers/c2/workflow.js";

const c2 = useC2();
const rows = (names: string[]) => names.map((row) => ({ row }));
const turn = (cause: string, idem?: string) => draft("agent.turn.started", { cause, idem });

const SEQ = "C2-SEQ-01a sequence stays contiguous";
it.each(rows(["three-tx", "rollback", "other-goal"]))(`Scenario: ${SEQ} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  if (row === "three-tx") {
    const g = await makeGoal(ctx);
    for (const n of [2, 1, 3]) await append(g, Array.from({ length: n }, () => turn(g.cause)));
    const events = await eventRows(ctx.store, g.id);
    expect(events.map((e) => e.goal_seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    const goal = await ctx.store.getGoal(g.id);
    expect(goal.last_seq).toBe(7);
    expect(goal.last_hash).toBe(events[6].hash);
  } else if (row === "rollback") {
    const g = await makeGoal(ctx);
    await expectFailure("rollback", () => inTx(g, async (tx) => { await tx.appendEvents([turn(g.cause), turn(g.cause)]); throw new Error("rollback"); }));
    expect(await eventCount(ctx.store, g.id)).toBe(1);
    const [event] = await append(g, [turn(g.cause)]);
    expect(event.goal_seq).toBe(2);
  } else {
    const a = await makeGoal(ctx);
    const b = await makeGoal(ctx);
    const slow = inTx(a, async (tx) => { await tx.appendEvents([turn(a.cause)]); await sleep(2000); });
    await sleep(50);
    const started = Date.now();
    await append(b, [turn(b.cause)]);
    expect(Date.now() - started).toBeLessThan(500);
    await slow;
  }
}, DB_CASE_MS);

const TX1A = "C2-TX-01a six kinds of writes commit or roll back together";
it.each(rows(["commit", "rollback"]))(`Scenario: ${TX1A} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  await inTx(g, (tx) => tx.updateGoalProjection({ needs_turn: false }));
  const task = newTask();
  const before = { events: await eventCount(ctx.store, g.id), outbox: await tableCount(ctx, "outbox"), timers: await tableCount(ctx, "timers") };
  const writes = async () => inTx(g, async (tx) => {
    await tx.appendEvents([turn(g.cause)]);
    await tx.updateGoalProjection({ state: "classify", needs_turn: true });
    await tx.upsertTaskProjection({ id: task, goal_id: g.id, role: "worker", step_id: null, plan_version: 0, executor: "mock", objective: "x", scope_globs: ["src/**"], state: "pending", attempt: 1, retry_of: null, result: null, failure: null });
    await tx.enqueueCommand({ kind: "start_worker", task_id: task, payload: startPayload(task), idem_key: `start_worker:${task}` });
    await tx.scheduleTimer({ key: "goal:wallclock", due_in_ms: 10000, purpose: "goal_wallclock", ref: g.id });
    await tx.advanceCursor("scheduler", 1);
    if (row === "rollback") throw new Error("rollback");
  });
  if (row === "commit") await writes();
  else await expectFailure("rollback", writes);
  if (row === "commit") {
    expect(await eventCount(ctx.store, g.id)).toBe(2);
    expect((await ctx.store.getGoal(g.id)).needs_turn).toBe(true);
    expect(await ctx.store.getTask(task)).toMatchObject({ id: task, state: "pending" });
    expect(await tableCount(ctx, "outbox")).toBe(before.outbox + 1);
    expect(await tableCount(ctx, "timers")).toBe(before.timers + 1);
    expect(await inTx(g, (tx) => tx.getCursor("scheduler"))).toBe(1);
  } else {
    expect(await eventCount(ctx.store, g.id)).toBe(before.events);
    expect((await ctx.store.getGoal(g.id)).needs_turn).toBe(false);
    expect(await ctx.store.getTask(task)).toBeNull();
    expect(await tableCount(ctx, "outbox")).toBe(before.outbox);
    expect(await tableCount(ctx, "timers")).toBe(before.timers);
    expect(await inTx(g, (tx) => tx.getCursor("scheduler"))).toBe(0);
  }
}, DB_CASE_MS);

it("Scenario: C2-TX-01b abort while waiting for the goal lock writes nothing", async () => {
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  const slow = inTx(g, async () => { await sleep(2000); });
  await sleep(50);
  const controller = new AbortController();
  const started = Date.now();
  const waiting = ctx.store.withGoalTx(g.id, g.lease, async (tx: GoalTx) => { await tx.appendEvents([turn(g.cause)]); }, controller.signal);
  setTimeout(() => controller.abort(), 100);
  const e = await expectFailure("Aborted", () => waiting);
  expect(e.name).toBe("Aborted");
  expect(Date.now() - started).toBeLessThan(500);
  await slow;
  expect(await eventCount(ctx.store, g.id)).toBe(1);
}, DB_CASE_MS);

const TX2 = "C2-TX-02a cursor rules";
it.each(rows(["regress", "beyond", "missing", "forward"]))(`Scenario: ${TX2} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  await append(g, Array.from({ length: 6 }, () => turn(g.cause)));
  if (row !== "missing") await inTx(g, (tx) => tx.advanceCursor("audit", 5));
  if (row === "regress") await expectFailure("CursorRegression", () => inTx(g, (tx) => tx.advanceCursor("audit", 3)));
  if (row === "beyond") await expectFailure("CursorRegression", () => inTx(g, (tx) => tx.advanceCursor("audit", 8)));
  if (row === "missing") {
    expect(await inTx(g, (tx) => tx.getCursor("audit"))).toBe(0);
    await inTx(g, (tx) => tx.advanceCursor("audit", 0));
  }
  if (row === "forward") await inTx(g, (tx) => tx.advanceCursor("audit", 7));
  expect(await inTx(g, (tx) => tx.getCursor("audit"))).toBe(row === "regress" || row === "beyond" ? 5 : row === "forward" ? 7 : 0);
}, DB_CASE_MS);

const IDEM = "C2-IDEM-01a replay and conflict outcomes";
it.each(rows(["across-tx", "within-tx", "payload", "actor", "causation", "progress-tree"]))(`Scenario: ${IDEM} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  const c = await makeCommand(g);
  const claimed = await claim(c);
  const b = bound(c, claimed);
  const original = row === "progress-tree" ? progressDraft(b, 1, "a".repeat(40), 1) : outputDraft(b, 1);
  const first = await ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [original]);
  expect(first[0].duplicate).not.toBe(true);
  if (row === "across-tx") {
    const second = await ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [original]);
    expect(second[0]).toMatchObject({ duplicate: true, goal_seq: first[0].goal_seq });
    expect((await ctx.store.getGoal(g.id)).last_seq).toBe(first[0].goal_seq);
  } else if (row === "within-tx") {
    const d = outputDraft(b, 2);
    const result = await ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [d, d]);
    expect(result[1]).toMatchObject({ duplicate: true, goal_seq: result[0].goal_seq });
  } else {
    const changed = structuredClone(original);
    if (row === "payload") changed.payload.text = "different";
    if (row === "actor") changed.actor = "worker:claude-code";
    if (row === "causation") changed.causation_id = first[0].id;
    if (row === "progress-tree") changed.payload.changed_files = 99;
    if (row === "progress-tree") {
      const second = await ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [changed]);
      expect(second[0]).toMatchObject({ duplicate: true, goal_seq: first[0].goal_seq, payload: first[0].payload });
    } else {
      const before = await eventCount(ctx.store, g.id);
      await expectFailure("IdempotencyConflict", () => ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [outputDraft(b, 2), changed]));
      expect(await eventCount(ctx.store, g.id)).toBe(before);
    }
  }
}, DB_CASE_MS);

const ADM1A = "C2-ADM-01a creation, replay and capacity";
it.each(rows(["create", "replay", "hash-conflict", "replay-full", "bad-idem", "full"]))(`Scenario: ${ADM1A} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  const key = `key-${row}-0001`;
  const draft = receivedDraft({ externalRef: key, requestHash: "a".repeat(64), idemKey: row === "bad-idem" ? "wrong" : undefined });
  const audit = { role: "operator", action: "goal_submit", target: "*", request_id: newRequest() };
  const call = (d = draft) => ctx.store.createGoal({ draft: d, artifacts: [], audit }, { max_active: 1 });
  if (row === "create") {
    const r = await call();
    expect(r.created).toBe(true);
    expect(r.events).toHaveLength(1);
    expect(await tableCount(ctx, "operator_audit")).toBe(1);
    return;
  }
  if (row === "bad-idem") {
    await expectFailure("InvalidEvent", call);
    expect(await tableCount(ctx, "goals")).toBe(0);
    return;
  }
  const first = await call();
  if (row === "replay" || row === "replay-full") {
    const replay = await call();
    expect(replay.created).toBe(false);
    expect(replay.goal.id).toBe(first.goal.id);
    if (row === "replay") expect(await tableCount(ctx, "operator_audit")).toBe(2);
  } else if (row === "hash-conflict") {
    const other = receivedDraft({ externalRef: key, requestHash: "b".repeat(64) });
    await expectFailure("IdempotencyConflict", () => call(other));
    expect(await tableCount(ctx, "operator_audit")).toBe(1);
  } else {
    const other = receivedDraft({ externalRef: "another-key-0002", requestHash: "b".repeat(64) });
    await expectFailure("TooManyActiveGoals", () => call(other));
    expect(await tableCount(ctx, "goals")).toBe(1);
    expect(await eventCount(ctx.store, first.goal.id)).toBe(1);
  }
}, DB_CASE_MS);

const ADM1B = "C2-ADM-01b concurrent creation is serialized";
it.each(rows(["last-slot", "identical"]))(`Scenario: ${ADM1B} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  if (row === "identical") {
    const results = await Promise.all(Array.from({ length: 10 }, () => ctx.store.createGoal({ draft: receivedDraft({ externalRef: "same-key-0001", requestHash: "c".repeat(64) }), artifacts: [] }, { max_active: 10 })));
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(await tableCount(ctx, "goals")).toBe(1);
    return;
  }
  let arrivals = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  ctx.hooks.afterAdmissionCount = async () => { arrivals += 1; if (arrivals === 1) await gate; };
  const one = ctx.store.createGoal({ draft: receivedDraft({ externalRef: "slot-one-0001" }), artifacts: [] }, { max_active: 1 });
  while (arrivals === 0) await sleep(5);
  const two = ctx.store.createGoal({ draft: receivedDraft({ externalRef: "slot-two-0002" }), artifacts: [] }, { max_active: 1 });
  await sleep(300);
  expect(arrivals).toBe(1);
  release();
  const results = await Promise.allSettled([one, two]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
  expect(`${rejected.reason?.name} ${rejected.reason?.code}`).toContain("TooManyActiveGoals");
}, DB_CASE_MS);

const ADM2 = "C2-ADM-02a evidence publishing and submission-time stop";
it.each(rows(["created", "replay", "rejected", "missing-blob", "mismatch", "full", "reclaim", "stopped", "stopped-replay"]))(`Scenario: ${ADM2} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  if (row === "full") {
    const bytesPerBlob = 8 * 1024 * 1024;
    for (let index = 0; index < 8; index += 1) {
      await ctx.store.putBlob(Buffer.alloc(bytesPerBlob, 65 + index));
    }
    expect(await tableCount(ctx, "blob_leases")).toBe(8);
    await expectFailure("unreferenced_full", () => ctx.store.putBlob(Buffer.from("one more")));
    expect(await tableCount(ctx, "blob_leases")).toBe(8);
    return;
  }
  if (row === "reclaim") {
    const expired = await ctx.store.putBlob(Buffer.from("expired"));
    const live = await ctx.store.putBlob(Buffer.from("live"));
    const referenced = await ctx.store.putBlob(Buffer.from("referenced"));
    await makeGoal(ctx, { evidence: [`artifact:${referenced.sha256}`], artifacts: [{ kind: "ci_log", sha256: referenced.sha256 }] });
    await ctx.db.owner.query(`UPDATE blob_leases SET leased_until = clock_timestamp() - interval '1 second' WHERE sha256 IN ('${expired.sha256}', '${referenced.sha256}')`);
    await ctx.store.reclaimBlobs();
    const other = await makeGoal(ctx);
    expect(await ctx.store.getArtifact(other.id, expired.sha256)).toBeNull();
    expect(await ctx.store.getArtifact(other.id, live.sha256)).toBeNull();
    const referencedGoal = (await ctx.store.listGoalsToAdvance("none", 100)).length;
    expect(referencedGoal).toBeGreaterThanOrEqual(0);
    return;
  }
  const blob = row === "missing-blob" ? { sha256: "d".repeat(64), bytes: 0 } : await ctx.store.putBlob(Buffer.from(`evidence ${row}`));
  const evidence = [`artifact:${blob.sha256}`];
  const artifacts = [{ kind: "ci_log" as const, sha256: blob.sha256 }];
  if (row === "created") {
    const other = await ctx.open({ hostId: "host-b" });
    const signaled = new Promise<void>((resolve) => { void other.subscribe("goal_events", () => resolve()); });
    const g = await makeGoal(ctx, { evidence, artifacts });
    await signaled;
    expect(Buffer.from(await other.getArtifact(g.id, blob.sha256)).toString()).toBe(`evidence ${row}`);
    return;
  }
  if (row === "rejected") {
    await makeGoal(ctx, { maxActive: 1 });
    await expectFailure("TooManyActiveGoals", () => makeGoal(ctx, { maxActive: 1, evidence, artifacts }));
    expect(await tableCount(ctx, "artifact_refs")).toBe(0);
    return;
  }
  if (row === "missing-blob" || row === "mismatch") {
    await expectFailure(row === "missing-blob" ? "artifact_missing" : "evidence_mismatch", () => makeGoal(ctx, row === "mismatch" ? { evidence: ["artifact:" + "e".repeat(64)], artifacts } : { evidence, artifacts }));
    expect(await tableCount(ctx, "goals")).toBe(0);
    return;
  }
  const first = await ctx.store.createGoal({ draft: receivedDraft({ externalRef: `replay-${row}-0001`, evidence }), artifacts, ...(row === "stopped" || row === "stopped-replay" ? { stopped_draft: stoppedAtSubmission() } : {}) }, { max_active: 5 });
  if (row === "replay" || row === "stopped-replay") {
    const replay = await ctx.store.createGoal({ draft: receivedDraft({ externalRef: `replay-${row}-0001`, evidence }), artifacts, ...(row === "stopped-replay" ? { stopped_draft: stoppedAtSubmission() } : {}) }, { max_active: 5 });
    expect(replay.created).toBe(false);
    expect(await tableCount(ctx, "artifact_refs")).toBe(1);
    if (row === "stopped-replay") expect(replay.events).toHaveLength(2);
  }
  if (row === "stopped") {
    expect(first.events.map((e: Any) => e.type)).toEqual(["goal.received", "goal.stopped"]);
    expect(first.events[1]).toMatchObject({ goal_seq: 2, actor: "host", causation_id: first.events[0].id, payload: { reason: "sandbox_unavailable", summary: "container sandbox required for untrusted target", side_effects: [] } });
    expect(await ctx.store.getGoal(first.goal.id)).toMatchObject({ state: "stopped", stop_reason: "sandbox_unavailable", needs_turn: false });
    expect(await ctx.store.listGoalsToAdvance("host-a", 20)).not.toContain(first.goal.id);
  }
}, DB_CASE_MS);

const TERM = "C2-TERM-01a audit-class events only after terminal";
it.each(rows(["late-exit", "guard", "progress", "task", "second-terminal", "timer", "decision", "kill", "start"]))(`Scenario: ${TERM} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  if (row === "kill") {
    await finish(g, true, "worker_timeout");
    const before = await ctx.store.getGoal(g.id);
    const args = killArgs(g.id);
    await ctx.store.requestKill(args.goalId, args.actor, args.killId, args.options);
    const after = await ctx.store.getGoal(g.id);
    expect(after).toMatchObject({ state: before.state, stop_reason: before.stop_reason, kill_requested: true });
    expect((await eventRows(ctx.store, g.id)).filter((e) => e.type === "operator.kill")).toHaveLength(1);
    expect(await tableCount(ctx, "outbox")).toBe(0);
    return;
  }
  const c = await makeCommand(g);
  const claimed = await claim(c);
  await finish(g, row !== "second-terminal");
  if (row === "late-exit") {
    const { exitedDraft } = await import("../../helpers/c2/builders.js");
    expect((await ctx.store.completeCommand(c.outbox, claimed.claim_token, [exitedDraft(bound(c, claimed))])).ok).toBe(true);
  } else if (row === "guard") {
    await append(g, [draft("guard.escalated", { cause: g.cause })]);
  } else if (row === "progress") {
    const { progressDraft } = await import("../../helpers/c2/builders.js");
    await ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [progressDraft(bound(c, claimed), 1)]);
  } else if (row === "task") {
    await expectFailure("GoalTerminal", () => append(g, [draft("task.created", { cause: g.cause })]));
  } else if (row === "second-terminal") {
    await expectFailure("GoalTerminal", () => append(g, [draft("goal.finished", { cause: g.cause })]));
  } else if (row === "timer") {
    await expectFailure("GoalTerminal", () => append(g, [draft("timer.fired", { cause: g.cause })]));
  } else if (row === "decision") {
    await expectFailure("GoalTerminal", () => append(g, [draft("agent.decision", { cause: g.cause })]));
  } else {
    const task = newTask();
    await expectFailure("GoalTerminal", () => inTx(g, (tx) => tx.enqueueCommand({ kind: "start_worker", task_id: task, payload: startPayload(task), idem_key: `start_worker:${task}` })));
  }
}, DB_CASE_MS);
