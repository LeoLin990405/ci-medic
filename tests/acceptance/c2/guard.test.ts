import { expect, it } from "vitest";
import { DB_CASE_MS, useC2, type Ctx } from "../../helpers/c2/store.js";
import type { EmergencyTx } from "../../../src/orchestration/ports/event-store.js";
import { draft, outputDraft, startedDraft, stopPayload, stoppedDraft } from "../../helpers/c2/builders.js";
import { append, begin, bound, claim, eventCount, eventRows, expectFailure, inTx, makeCommand, makeGoal, tableCount, type GoalFixture } from "../../helpers/c2/workflow.js";

const c2 = useC2();
const rows = (names: string[]) => names.map((row) => ({ row }));
const NAME = "C2-GUARD-01a L3 storage outcomes";

async function seventeen(ctx: Ctx): Promise<GoalFixture> {
  const g = await makeGoal(ctx);
  await append(g, Array.from({ length: 16 }, () => draft("agent.turn.started", { cause: g.cause })));
  return g;
}

it.each(rows(["increments", "restart", "consumed", "consumers", "fenced", "rate", "emergency-atomic", "emergency-rollback", "emergency-forbidden", "dead-letter-dup", "revoke"]))(`Scenario: ${NAME} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  if (row === "rate") {
    const g = await makeGoal(ctx);
    const c = await makeCommand(g);
    const claimed = await claim(c);
    expect(await begin(c, claimed)).toMatchObject({ ok: true });
    await ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [startedDraft(bound(c, claimed))]);
    await ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, Array.from({ length: 20 }, (_, i) => outputDraft(bound(c, claimed), i + 1)));
    await append(g, Array.from({ length: 7 }, () => draft("agent.turn.started", { cause: g.cause })));
    const other = await makeGoal(ctx);
    await append(other, Array.from({ length: 5 }, () => draft("agent.turn.started", { cause: other.cause })));
    expect(await ctx.store.countRecentEvents(g.id, 60, { exclude_types: ["worker.output"] })).toEqual({ count: 10 });
    return;
  }
  if (row === "revoke") {
    const g = await makeGoal(ctx);
    const result = await ctx.store.revokeLease(g.id, g.lease.holder, g.lease.epoch);
    expect(result.epoch).toBe(g.lease.epoch + 1);
    await expectFailure("LeaseLost", () => inTx(g, (tx) => tx.appendEvents([draft("agent.turn.started", { cause: g.cause })])));
    expect((await ctx.store.acquireLease(g.id, "B", 10000)).epoch).toBe(g.lease.epoch + 2);
    return;
  }
  if (row.startsWith("emergency") || row === "dead-letter-dup") {
    const g = await makeGoal(ctx);
    const c = await makeCommand(g);
    const claimed = await claim(c);
    expect(await begin(c, claimed)).toMatchObject({ ok: true });
    await ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [startedDraft(bound(c, claimed))]);
    await append(g, Array.from({ length: 14 }, () => draft("agent.turn.started", { cause: g.cause })));
    await inTx(g, (tx) => tx.advanceCursor("scheduler", 16));
    await inTx(g, async (tx) => {
      await tx.scheduleTimer({ key: "goal:wallclock", due_in_ms: 10000, purpose: "goal_wallclock", ref: g.id });
      await tx.scheduleTimer({ key: `worker:${c.task}`, due_in_ms: 10000, purpose: "worker_wallclock", ref: c.task });
    });
    if (row === "emergency-forbidden") {
      await expectFailure("EntryNotAllowed", () => g.store.withEmergencyTx(g.id, g.lease, (tx: EmergencyTx) => tx.appendEvents([draft("task.created", { cause: g.cause })])));
      await expectFailure("EntryNotAllowed", () => g.store.withEmergencyTx(g.id, g.lease, (tx: EmergencyTx) => tx.cancelTimer("goal:wallclock")));
      await expectFailure("EntryNotAllowed", () => g.store.withEmergencyTx(g.id, g.lease, (tx: EmergencyTx) => tx.updateGoalProjection({ projection_source: "normal" })));
      expect(await eventCount(ctx.store, g.id)).toBe(17);
      return;
    }
    if (row === "emergency-rollback") ctx.hooks.beforeCommit = async () => {
      delete ctx.hooks.beforeCommit;
      throw new Error("emergency rollback");
    };
    const taskId = c.task;
    const operation = g.store.withEmergencyTx(g.id, g.lease, async (tx: EmergencyTx) => {
      await tx.deadLetter("scheduler", 17, "delivery_count");
      await tx.appendEvents([draft("guard.escalated", { cause: g.cause, payload: { level: "stop", detector: "delivery_count", task_id: null, turn_id: null } }), stoppedDraft(g.cause, "internal_error")]);
      await tx.enqueueCommand({ kind: "stop_worker", task_id: taskId, payload: stopPayload(taskId), idem_key: `stop_worker:${taskId}` });
      await tx.updateGoalProjection({ state: "stopped", stop_reason: "internal_error", projection_source: "emergency" });
      await tx.advanceCursor("scheduler", 17);
    });
    if (row === "emergency-rollback") {
      await expectFailure("emergency rollback", () => operation);
      expect(await tableCount(ctx, "dead_letters")).toBe(0);
      expect(await eventCount(ctx.store, g.id)).toBe(17);
      expect((await ctx.store.getGoal(g.id)).state).not.toBe("stopped");
      expect(await ctx.store.findCommandByIdemKey(`stop_worker:${taskId}`)).toBeNull();
      expect(await inTx(g, (tx) => tx.getCursor("scheduler"))).toBe(16);
      return;
    }
    await operation;
    expect(await tableCount(ctx, "dead_letters")).toBe(1);
    const events = await eventRows(ctx.store, g.id);
    expect(events.slice(-2).map((e) => e.type)).toEqual(["guard.escalated", "goal.stopped"]);
    expect(await ctx.store.getGoal(g.id)).toMatchObject({ state: "stopped", stop_reason: "internal_error", projection_source: "emergency" });
    expect(await ctx.store.findCommandByIdemKey(`stop_worker:${taskId}`)).toBeTruthy();
    expect(await inTx(g, (tx) => tx.getCursor("scheduler"))).toBe(17);
    expect(await tableCount(ctx, "timers")).toBe(2);
    if (row === "dead-letter-dup") {
      await g.store.withEmergencyTx(g.id, g.lease, (tx: EmergencyTx) => tx.deadLetter("scheduler", 17, "delivery_count"));
      expect(await tableCount(ctx, "dead_letters")).toBe(1);
      const app = await ctx.db.app();
      await expectFailure("42501", () => app.query("UPDATE dead_letters SET detector = 'event_rate'"));
      await expectFailure("42501", () => app.query("DELETE FROM dead_letters"));
      app.close();
    }
    return;
  }
  const g = await seventeen(ctx);
  if (row === "fenced") {
    await ctx.store.revokeLease(g.id, g.lease.holder, g.lease.epoch);
    await expectFailure("LeaseLost", () => ctx.store.noteDelivery(g.id, g.lease, "scheduler", 17));
    await expectFailure("LeaseLost", () => ctx.store.withEmergencyTx(g.id, g.lease, async () => undefined));
    expect(await tableCount(ctx, "event_deliveries")).toBe(0);
    expect(await tableCount(ctx, "dead_letters")).toBe(0);
    expect(await eventCount(ctx.store, g.id)).toBe(17);
    return;
  }
  if (row === "consumed") await inTx(g, (tx) => tx.advanceCursor("scheduler", 17));
  if (row === "restart") {
    expect((await ctx.store.noteDelivery(g.id, g.lease, "scheduler", 17)).count).toBe(1);
    expect((await ctx.store.noteDelivery(g.id, g.lease, "scheduler", 17)).count).toBe(2);
    ctx.store = await ctx.restart(ctx.store);
    g.store = ctx.store;
    expect((await ctx.store.noteDelivery(g.id, g.lease, "scheduler", 17)).count).toBe(3);
    return;
  }
  if (row === "consumers") {
    expect((await ctx.store.noteDelivery(g.id, g.lease, "scheduler", 17)).count).toBe(1);
    expect((await ctx.store.noteDelivery(g.id, g.lease, "audit", 17)).count).toBe(1);
    return;
  }
  if (row === "consumed") {
    const result = await ctx.store.noteDelivery(g.id, g.lease, "scheduler", 17);
    expect(result.consumed).toBe(true);
    expect(result.count).toBe(0);
    return;
  }
  for (const expected of [1, 2, 3]) {
    expect((await ctx.store.noteDelivery(g.id, g.lease, "scheduler", 17)).count).toBe(expected);
    await expectFailure("processing rollback", () => inTx(g, async (tx) => { await tx.appendEvents([draft("agent.turn.started", { cause: g.cause })]); throw new Error("processing rollback"); }));
  }
}, DB_CASE_MS);
