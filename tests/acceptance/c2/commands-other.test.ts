import { expect, it } from "vitest";
import { DB_CASE_MS, useC2, type Any } from "../../helpers/c2/store.js";
import { newId, newTask, outputDraft, startPayload, stopPayload } from "../../helpers/c2/builders.js";
import { bound, claim, expectFailure, finish, inTx, killArgs, makeCommand, makeGoal, makeStop, readCommand, sleep } from "../../helpers/c2/workflow.js";
import { lit } from "../../helpers/c2/pg.js";

const c2 = useC2();
const rows = (names: string[]) => names.map((row) => ({ row }));

const LIVE = "C2-CMD-07a liveness outcomes";
it.each(rows(["live", "killed", "expired", "terminal", "locked"]))(`Scenario: ${LIVE} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  const c = await makeCommand(g);
  const claimed = await claim(c, "A", row === "expired" ? 50 : 60000);
  if (row === "expired") await sleep(80);
  if (row === "terminal") await finish(g, true);
  if (row === "killed") {
    const args = killArgs(g.id);
    await ctx.store.requestKill(args.goalId, args.actor, args.killId, args.options);
  }
  if (row === "locked") {
    const owner = await ctx.db.ownerSession("c2-liveness-lock");
    await owner.query(`BEGIN; SELECT id FROM goals WHERE id = '${g.id}' FOR UPDATE`);
    const args = killArgs(g.id);
    const killing = ctx.store.requestKill(args.goalId, args.actor, args.killId, args.options);
    await sleep(100);
    let returned = false;
    const checking = ctx.store.assertCommandLive(c.outbox, claimed.claim_token, { lock: true }).then((v: Any) => { returned = true; return v; });
    await sleep(100);
    expect(returned).toBe(false);
    await owner.query("ROLLBACK");
    await killing;
    expect(await checking).toMatchObject({ kill_requested: true });
    const second = await ctx.db.ownerSession("c2-liveness-after");
    await second.query(`BEGIN; SELECT id FROM goals WHERE id = '${g.id}' FOR UPDATE; ROLLBACK`);
    second.close();
    owner.close();
    return;
  }
  const result = await ctx.store.assertCommandLive(c.outbox, claimed.claim_token);
  if (row === "live") expect(result).toMatchObject({ live: true, kill_requested: false, goal_terminal: false, stop_requested: false });
  if (row === "killed") expect(result).toMatchObject({ live: true, kill_requested: true, stop_requested: true });
  if (row === "expired") expect(result.live).toBe(false);
  if (row === "terminal") expect(result.goal_terminal).toBe(true);
}, DB_CASE_MS);

const KEYS = "C2-CMD-08a key semantics";
it.each(rows(["start-dup", "start-conflict", "review-conflict", "stop-collapse", "kill-coexists", "kill-dup", "rearm", "find"]))(`Scenario: ${KEYS} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  if (row === "start-dup" || row === "start-conflict") {
    const c = await makeCommand(g);
    if (row === "start-dup") {
      const result = await inTx(g, (tx) => tx.enqueueCommand({ kind: "start_worker", task_id: c.task, payload: startPayload(c.task), idem_key: c.idemKey }));
      expect(result.duplicate).toBe(true);
    } else {
      await expectFailure("IdempotencyConflict", () => inTx(g, (tx) => tx.enqueueCommand({ kind: "start_worker", task_id: c.task, payload: startPayload(c.task, { objective: "different" }), idem_key: c.idemKey })));
    }
    return;
  }
  if (row === "review-conflict") {
    const c = await makeCommand(g, "run_review");
    const stored = await ctx.db.owner.scalar(`SELECT payload FROM outbox WHERE id = ${lit(c.outbox)}`);
    const payload = JSON.parse(String(stored));
    await expectFailure("IdempotencyConflict", () => inTx(g, (tx) => tx.enqueueCommand({ kind: "run_review", task_id: c.task, payload: { ...payload, head: "f".repeat(40) }, idem_key: c.idemKey })));
    return;
  }
  const c = await makeCommand(g);
  const isKill = row === "kill-coexists" || row === "kill-dup" || row === "find";
  const stop = await makeStop(g, c.task, isKill, isKill ? "kill" : row === "stop-collapse" ? "timeout" : "stop");
  if (row === "stop-collapse") {
    const result = await inTx(g, (tx) => tx.enqueueCommand({ kind: "stop_worker", task_id: c.task, payload: stopPayload(c.task, "stop"), idem_key: stop.idemKey }));
    expect(result.duplicate).toBe(true);
    expect((await readCommand(stop)).payload.reason).toBe("timeout");
  } else if (row === "kill-coexists") {
    const normal = await makeStop(g, c.task, false);
    expect(normal.outbox).not.toBe(stop.outbox);
  } else if (row === "kill-dup") {
    await claim(stop);
    const result = await inTx(g, (tx) => tx.enqueueCommand({ kind: "stop_worker", task_id: c.task, payload: stopPayload(c.task, "kill"), idem_key: stop.idemKey }));
    expect(result.duplicate).toBe(true);
  } else if (row === "rearm") {
    const claimed = await claim(stop);
    const originalPayload = (await readCommand(stop)).payload;
    await ctx.store.completeCommand(stop.outbox, claimed.claim_token, []);
    const result = await inTx(g, (tx) => tx.enqueueCommand({ kind: "stop_worker", task_id: c.task, payload: stopPayload(c.task, "stop"), idem_key: stop.idemKey }));
    expect(result.rearmed).toBe(true);
    expect(await readCommand(stop)).toMatchObject({ state: "pending", attempts: 0, rearm_count: 1, payload: originalPayload });
  } else if (row === "find") {
    expect(await ctx.store.findCommandByIdemKey(stop.idemKey)).toMatchObject({ kind: "stop_worker" });
    expect((await readCommand(stop)).payload).toMatchObject({ reason: "kill" });
  }
}, DB_CASE_MS);

const PROGRESS = "C2-CMD-10a fenced progress outcomes";
it.each(rows(["ok", "expired", "superseded", "other-goal", "unknown"]))(`Scenario: ${PROGRESS} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  const c = await makeCommand(g);
  const first = await claim(c, "A", row === "expired" || row === "superseded" ? 50 : 60000);
  if (row === "unknown") {
    await expectFailure("GoalNotFound", () => ctx.store.appendCommandEvents(newId("o"), first.claim_token, [outputDraft(bound(c, first))]));
    return;
  }
  if (row === "other-goal") {
    const h = await makeGoal(ctx);
    const hc = await makeCommand(h);
    const other = await claim(hc, "B");
    await expectFailure("StaleClaim", () => ctx.store.appendCommandEvents(c.outbox, other.claim_token, [outputDraft(bound(c, first))]));
    return;
  }
  if (row === "expired") {
    await sleep(80);
    await expectFailure("StaleClaim", () => ctx.store.appendCommandEvents(c.outbox, first.claim_token, [outputDraft(bound(c, first))]));
    return;
  }
  if (row === "superseded") {
    await sleep(80);
    const second = await claim(c, "A");
    await expectFailure("StaleClaim", () => ctx.store.appendCommandEvents(c.outbox, first.claim_token, [outputDraft(bound(c, first))]));
    await ctx.store.appendCommandEvents(c.outbox, second.claim_token, [outputDraft(bound(c, second))]);
    return;
  }
  const previousLastSeq = Number((await ctx.store.getGoal(g.id)).last_seq);
  const other = await ctx.open({ hostId: "B", hooks: {} });
  await ctx.store.releaseLease(g.id, g.lease.holder, g.lease.epoch);
  expect(await other.acquireLease(g.id, "B", 10000)).not.toBeNull();
  const result = await ctx.store.appendCommandEvents(c.outbox, first.claim_token, [outputDraft(bound(c, first))]);
  expect(result[0].goal_seq).toBe(previousLastSeq + 1);
  expect((await ctx.store.getGoal(g.id)).last_seq).toBe(previousLastSeq + 1);
}, DB_CASE_MS);
