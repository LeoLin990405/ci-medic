import { expect, it } from "vitest";
import { DB_CASE_MS, useC2 } from "../../helpers/c2/store.js";
import { exitedDraft, newTask } from "../../helpers/c2/builders.js";
import { begin, bound, claim, claimKind, eventRows, expectFailure, makeCommand, makeGoal, makeStop, readCommand, sleep } from "../../helpers/c2/workflow.js";

const c2 = useC2();
const rows = (names: string[]) => names.map((row) => ({ row }));

it("Scenario: C2-CMD-01a concurrent claimers never share a command", async () => {
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  for (let i = 0; i < 5; i++) await makeCommand(g);
  const [a, b] = await Promise.all([claimKind(ctx.store, "start_worker", "A"), claimKind(ctx.store, "start_worker", "B")]);
  const all = [...a, ...b];
  expect(all).toHaveLength(5);
  expect(new Set(all.map((r) => r.outbox_id ?? r.id)).size).toBe(5);
  expect(new Set(all.map((r) => r.claim_token)).size).toBe(5);
}, DB_CASE_MS);

const C1 = "C2-CMD-01b claim details";
it.each(rows(["reclaim", "stop-first", "intent", "bad-kind", "stop-no-goal-lock"]))(`Scenario: ${C1} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  if (row === "stop-first") {
    for (let i = 0; i < 3; i++) await makeCommand(g);
    const stop = await makeStop(g, newTask());
    const claimed = await ctx.store.claimCommands({ holder: "A", kinds: ["start_worker", "stop_worker", "run_review"], limit: 1, lease_ms: 60000 });
    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toMatchObject({ kind: "stop_worker", outbox_id: stop.outbox });
    return;
  }
  if (row === "bad-kind") {
    const c = await makeCommand(g);
    await expectFailure(/./, () => ctx.db.owner.query(`UPDATE outbox SET kind = 'push' WHERE id = '${c.outbox}'`));
    expect((await readCommand(c)).kind).toBe("start_worker");
    return;
  }
  if (row === "stop-no-goal-lock") {
    const stop = await makeStop(g, newTask(), true);
    const owner = await ctx.db.ownerSession("c2-goal-lock");
    await owner.query(`BEGIN; SELECT id FROM goals WHERE id = '${g.id}' FOR UPDATE`);
    let started = Date.now();
    const claimed = await claim(stop, "stop-lane");
    expect(Date.now() - started).toBeLessThan(100);
    started = Date.now();
    await ctx.store.assertCommandLive(stop.outbox, claimed.claim_token);
    expect(Date.now() - started).toBeLessThan(100);
    started = Date.now();
    await ctx.store.completeCommand(stop.outbox, claimed.claim_token, []);
    expect(Date.now() - started).toBeLessThan(100);
    await owner.query("ROLLBACK");
    owner.close();
    return;
  }
  const c = await makeCommand(g);
  const first = await claim(c, "A");
  let originalTime: number | undefined;
  let originalHost: string | undefined;
  if (row === "intent") {
    expect(await begin(c, first)).toMatchObject({ ok: true });
    const result = await ctx.db.owner.query(`SELECT spawn_intent_at, spawn_host FROM outbox WHERE id = '${c.outbox}'`);
    const intent = result.rows[0];
    if (!intent?.spawn_intent_at || !intent.spawn_host) throw new Error("fixture spawn intent was not persisted");
    originalTime = Date.parse(intent.spawn_intent_at);
    originalHost = intent.spawn_host;
  }
  await ctx.db.owner.query(`UPDATE outbox SET claim_expires_at = clock_timestamp() - interval '1 second' WHERE id = '${c.outbox}'`);
  const second = await claim(c, "B");
  expect(second.claim_token).not.toBe(first.claim_token);
  expect(second.attempts).toBe(2);
  if (row === "intent") {
    expect(Date.parse(second.spawn_intent_at)).toBe(originalTime);
    expect(second.spawn_host).toBe(originalHost);
  }
}, DB_CASE_MS);

const C2 = "C2-CMD-02a stale, expired and replayed calls";
it.each(rows(["superseded", "expired", "done", "replay-complete", "replay-fail", "replay-after-reclaim", "replay-other-op"]))(`Scenario: ${C2} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  const c = await makeCommand(g);
  const first = await claim(c, "A", 50);
  if (row === "expired") {
    await sleep(80);
    expect(await ctx.store.completeCommand(c.outbox, first.claim_token, [exitedDraft(bound(c, first))])).toEqual({ ok: false, reason: "stale_claim" });
    return;
  }
  if (row === "replay-fail") {
    expect(await ctx.store.failCommand(c.outbox, first.claim_token, { retry_in_ms: 5000, error: "retry" })).toMatchObject({ ok: true, state: "pending" });
    const before = (await readCommand(c)).next_attempt_at;
    expect(await ctx.store.failCommand(c.outbox, first.claim_token, { retry_in_ms: 5000, error: "retry" })).toMatchObject({ ok: true, state: "pending", replayed: true });
    expect((await readCommand(c)).next_attempt_at).toEqual(before);
    return;
  }
  if (row === "replay-after-reclaim") {
    await ctx.store.failCommand(c.outbox, first.claim_token, { retry_in_ms: 10, error: "retry" });
    await sleep(20);
    await claim(c, "A");
    expect(await ctx.store.failCommand(c.outbox, first.claim_token, { retry_in_ms: 10, error: "retry" })).toEqual({ ok: false, reason: "stale_claim" });
    return;
  }
  await sleep(80);
  const second = await claim(c, "A");
  if (row === "superseded") {
    expect(await ctx.store.completeCommand(c.outbox, first.claim_token, [exitedDraft(bound(c, first))])).toEqual({ ok: false, reason: "stale_claim" });
    expect(await readCommand(c)).toMatchObject({ state: "running" });
    expect(await ctx.store.assertCommandLive(c.outbox, second.claim_token)).toMatchObject({ live: true });
    expect((await eventRows(ctx.store, g.id)).filter((e) => e.type === "worker.exited")).toHaveLength(0);
    return;
  }
  if (row === "done" || row === "replay-complete" || row === "replay-other-op") {
    expect((await ctx.store.completeCommand(c.outbox, second.claim_token, [exitedDraft(bound(c, second))])).ok).toBe(true);
    if (row === "done" || row === "replay-other-op") expect(await ctx.store.failCommand(c.outbox, row === "done" ? first.claim_token : second.claim_token, { retry_in_ms: 1, error: "late" })).toEqual({ ok: false, reason: "stale_claim" });
    if (row === "done") expect(await readCommand(c)).toMatchObject({ state: "done" });
    if (row === "replay-complete") {
      expect(await ctx.store.completeCommand(c.outbox, second.claim_token, [exitedDraft(bound(c, second))])).toMatchObject({ ok: true, replayed: true });
      expect((await eventRows(ctx.store, g.id)).filter((e) => e.type === "worker.exited")).toHaveLength(1);
    }
  }
}, DB_CASE_MS);

it("Scenario: C2-CMD-03a failure between append and done leaves no trace", async () => {
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  const c = await makeCommand(g);
  const claimed = await claim(c);
  ctx.hooks.beforeCommandDone = async () => { throw new Error("before done"); };
  await expectFailure("before done", () => ctx.store.completeCommand(c.outbox, claimed.claim_token, [exitedDraft(bound(c, claimed))]));
  expect((await eventRows(ctx.store, g.id)).filter((e) => e.type === "worker.exited")).toHaveLength(0);
  expect(await readCommand(c)).toMatchObject({ state: "running" });
  expect(await ctx.store.assertCommandLive(c.outbox, claimed.claim_token)).toMatchObject({ live: true });
}, DB_CASE_MS);
