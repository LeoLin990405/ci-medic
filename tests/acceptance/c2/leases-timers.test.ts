import { expect, it } from "vitest";
import { DB_CASE_MS, useC2, type Ctx } from "../../helpers/c2/store.js";
import type { GoalTx, Lease } from "../../../src/orchestration/ports/event-store.js";
import { draft, newKillId, newRequest, newTask, startedDraft } from "../../helpers/c2/builders.js";
import { append, bound, claim, eventCount, eventRows, expectFailure, failure, finish, inTx, killArgs, makeCommand, makeGoal, sleep } from "../../helpers/c2/workflow.js";

const c2 = useC2();
const rows = (names: string[]) => names.map((row) => ({ row }));
const turn = (cause: string) => draft("agent.turn.started", { cause });

async function acquireAdvanceLease(ctx: Ctx, goalId: string, holder: string, ttlMs: number): Promise<Lease> {
  const acquired: { epoch: number } | null = await ctx.store.acquireLease(goalId, holder, ttlMs);
  if (acquired === null) throw new Error(`could not acquire the ${holder} fixture lease`);
  return { holder, epoch: acquired.epoch };
}

async function waitForAdvanceBarrier(entered: Promise<void>, advance: Promise<unknown>): Promise<void> {
  await Promise.race([
    entered,
    advance.then(() => { throw new Error("fixture advance returned without entering its transaction barrier"); }),
  ]);
}

const L1 = "C2-LEASE-01a acquisition outcomes";
it.each(rows(["held", "expired", "own-expired", "own-valid"]))(`Scenario: ${L1} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  await ctx.store.releaseLease(g.id, g.lease.holder, g.lease.epoch);
  const a = await acquireAdvanceLease(ctx, g.id, "A", row === "held" || row === "own-valid" ? 10000 : 200);
  if (row === "expired" || row === "own-expired") await sleep(300);
  if (row === "held" || row === "expired") {
    const b = await ctx.store.acquireLease(g.id, "B", 10000);
    if (row === "held") expect(b).toBeNull();
    else expect(b.epoch).toBe(a.epoch + 1);
  } else if (row === "own-expired") {
    const own = await ctx.store.acquireLease(g.id, "A", 10000);
    expect(own.epoch).toBe(a.epoch + 1);
    let called = false;
    await expectFailure("LeaseLost", () => ctx.store.withGoalTx(g.id, a, async () => { called = true; }));
    expect(called).toBe(false);
  } else {
    const before = await ctx.db.owner.scalar(`SELECT expires_at FROM goal_leases WHERE goal_id = '${g.id}'`);
    await sleep(20);
    const own = await ctx.store.acquireLease(g.id, "A", 20000);
    const after = await ctx.db.owner.scalar(`SELECT expires_at FROM goal_leases WHERE goal_id = '${g.id}'`);
    expect(own.epoch).toBe(a.epoch);
    expect(new Date(after).getTime()).toBeGreaterThan(new Date(before).getTime());
  }
}, DB_CASE_MS);

const L2 = "C2-LEASE-02a fencing outcomes";
it.each(rows(["taken-over", "expired", "expires-in-tx", "clock-advances"]))(`Scenario: ${L2} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  await ctx.store.releaseLease(g.id, g.lease.holder, g.lease.epoch);
  const a = await acquireAdvanceLease(ctx, g.id, "A", row === "clock-advances" ? 10000 : 100);
  if (row === "taken-over" || row === "expired") await sleep(150);
  if (row === "taken-over") await ctx.store.acquireLease(g.id, "B", 10000);
  if (row === "expires-in-tx") ctx.hooks.beforeFenceCheck = async () => { await sleep(200); };
  if (row === "clock-advances") {
    const times = await ctx.store.withGoalTx(g.id, a, async (tx: GoalTx) => { const first = await tx.now(); await sleep(50); return [first, await tx.now()]; });
    expect(new Date(times[1]).getTime() - new Date(times[0]).getTime()).toBeGreaterThanOrEqual(50);
    return;
  }
  let called = false;
  await expectFailure("LeaseLost", () => ctx.store.withGoalTx(g.id, a, async (tx: GoalTx) => { called = true; await tx.appendEvents([turn(g.cause)]); }));
  // A lease that expires inside the transaction must pass the opening check and fail the final fence.
  expect(called).toBe(row === "expires-in-tx");
  expect(await eventCount(ctx.store, g.id)).toBe(1);
}, DB_CASE_MS);

const L3 = "C2-LEASE-03a takeover, expiry and revocation during an advance";
it.each(rows(["valid", "expires", "revoked", "revoke-stale", "kill-takeover", "final-fence", "pid-reused", "reuse-after-check", "late-blocker", "unmarked-blocker", "takeover-forbidden"]))(`Scenario: ${L3} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  if (row === "revoke-stale") {
    await expectFailure("LeaseLost", () => ctx.store.revokeLease(g.id, g.lease.holder, g.lease.epoch + 100));
    expect((await ctx.store.acquireLease(g.id, "host-b", 1000))).toBeNull();
    return;
  }
  if (row === "takeover-forbidden") {
    await expectFailure("LeaseLost", () => ctx.store.takeOverForKill(g.id, newKillId(), "B"));
    expect(await ctx.store.acquireLease(g.id, "host-b", 1000)).toBeNull();
    return;
  }
  if (row === "unmarked-blocker") {
    const args = killArgs("*", "operator:admin");
    ctx.hooks.afterKillStepCommit = async ({ step }: { step: string }) => { if (step === "G1" || step === "registered") throw new Error("after G1"); };
    await expectFailure("after G1", () => ctx.store.requestKill(args.goalId, args.actor, args.killId, args.options));
    delete ctx.hooks.afterKillStepCommit;
    let releaseResume!: () => void;
    const resumeGate = new Promise<void>((r) => { releaseResume = r; });
    let resumeEntered!: () => void;
    const resumeWaiting = new Promise<void>((r) => { resumeEntered = r; });
    const resumer = await ctx.open({ hostId: "resumer", hooks: { afterSeqAllocated: async () => {
      resumeEntered();
      await resumeGate;
    } } });
    let resumeSettled = false;
    const resuming = resumer.resumeKill(args.killId);
    void resuming.then(() => { resumeSettled = true; }, () => { resumeSettled = true; });
    await waitForAdvanceBarrier(resumeWaiting, resuming);
    const taker = await ctx.open({ hostId: "taker", hooks: {} });
    let takeoverSettled = false;
    const taking = taker.takeOverForKill(g.id, args.killId, "taker");
    void taking.then(() => { takeoverSettled = true; }, () => { takeoverSettled = true; });
    await sleep(1200);
    expect(resumeSettled).toBe(false);
    expect(takeoverSettled).toBe(false);
    releaseResume();
    await resuming;
    await taking;
    expect((await eventRows(ctx.store, g.id)).filter((e) => e.type === "operator.kill")).toHaveLength(1);

    const owner = await ctx.db.ownerSession("c2-unmarked");
    await owner.query(`BEGIN; SELECT id FROM goals WHERE id = '${g.id}' FOR UPDATE`);
    const single = killArgs(g.id);
    const started = Date.now();
    const e = await expectFailure("partial", () => ctx.store.requestKill(single.goalId, single.actor, single.killId, single.options));
    expect(Date.now() - started).toBeGreaterThanOrEqual(2500);
    expect(e.text).toContain(single.killId);
    expect(await owner.scalar("SELECT 1")).toBe("1");
    await owner.query("ROLLBACK");
    owner.close();
    await ctx.store.resumeKill(single.killId);
    return;
  }
  if (row === "late-blocker") {
    const args = killArgs(g.id);
    await ctx.store.requestKill(args.goalId, args.actor, args.killId, args.options);
    const before = await eventCount(ctx.store, g.id);
    let entered!: () => void;
    const enteredPromise = new Promise<void>((r) => { entered = r; });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    ctx.hooks.beforeFenceCheck = async () => { entered(); await gate; };
    let settled = false;
    const advancing = inTx(g, async (tx) => { await tx.appendEvents([turn(g.cause)]); });
    void advancing.then(() => { settled = true; }, () => { settled = true; });
    await waitForAdvanceBarrier(enteredPromise, advancing);
    const marked = await ctx.db.owner.query(`SELECT xact_start FROM pg_stat_activity WHERE datname = current_database() AND usename = 'cimedic_app' AND application_name LIKE 'cimedic/adv/${g.id}/%'`);
    expect(marked.rows).toHaveLength(1);
    const txStarted = new Date(marked.rows[0].xact_start).getTime();
    const other = await ctx.open({ hostId: "host-b", hooks: {} });
    const started = Date.now();
    const taking = other.takeOverForKill(g.id, args.killId, "host-b");
    await sleep(250);
    expect(settled).toBe(false);
    const taken = await taking;
    expect(Date.now() - txStarted).toBeGreaterThanOrEqual(1000);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(taken.epoch).toBe(g.lease.epoch + 1);
    release();
    await expectFailure(/./, () => advancing);
    expect(await eventCount(ctx.store, g.id)).toBe(before);
    return;
  }
  if (row === "pid-reused" || row === "reuse-after-check") {
    const h = await makeGoal(ctx);
    const reused = await ctx.db.app("c2-reused");
    const blocker = await ctx.db.app("c2-blocker");
    if (row === "pid-reused") {
      await reused.query(`BEGIN; SET LOCAL application_name = 'cimedic/adv/${g.id}/${g.lease.epoch}'; SELECT id FROM goals WHERE id = '${g.id}' FOR UPDATE; COMMIT`);
      await reused.query(`BEGIN; SET LOCAL application_name = 'cimedic/adv/${h.id}/${h.lease.epoch}'; SELECT id FROM goals WHERE id = '${h.id}' FOR UPDATE`);
      await blocker.query(`BEGIN; SET LOCAL application_name = 'cimedic/adv/${g.id}/${g.lease.epoch}'; SELECT id FROM goals WHERE id = '${g.id}' FOR UPDATE`);
      const age = await blocker.scalar("SELECT xact_start FROM pg_stat_activity WHERE pid = pg_backend_pid()");
      const other = await ctx.open({ hostId: "host-b", hooks: {} });
      const args = killArgs(g.id);
      const started = Date.now();
      await other.requestKill(args.goalId, args.actor, args.killId, args.options);
      expect(Date.now() - new Date(age).getTime()).toBeGreaterThanOrEqual(1000);
      expect(Date.now() - started).toBeLessThan(2000);
      await expectFailure(/./, () => blocker.query("SELECT 1"));
      expect(await reused.scalar("SHOW application_name")).toBe(`cimedic/adv/${h.id}/${h.lease.epoch}`);
      await reused.query("COMMIT");
    } else {
      await blocker.query(`BEGIN; SET LOCAL application_name = 'cimedic/adv/${g.id}/${g.lease.epoch}'; SELECT id FROM goals WHERE id = '${g.id}' FOR UPDATE`);
      const other = await ctx.open({ hostId: "host-b", hooks: {} });
      const args = killArgs(g.id);
      const killing = other.requestKill(args.goalId, args.actor, args.killId, args.options);
      await sleep(100);
      await blocker.query("COMMIT");
      await blocker.query(`BEGIN; SET LOCAL application_name = 'cimedic/adv/${h.id}/${h.lease.epoch}'; SELECT id FROM goals WHERE id = '${h.id}' FOR UPDATE`);
      await killing;
      expect(await blocker.scalar("SHOW application_name")).toBe(`cimedic/adv/${h.id}/${h.lease.epoch}`);
      await blocker.query("COMMIT");
    }
    expect(await eventCount(ctx.store, h.id)).toBe(1);
    reused.close();
    blocker.close();
    return;
  }
  if (row === "kill-takeover" || row === "final-fence") {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const enteredPromise = new Promise<void>((r) => { entered = r; });
    if (row === "final-fence") ctx.hooks.beforeCommit = async () => { entered(); await gate; };
    else ctx.hooks.beforeFenceCheck = async () => { entered(); await gate; };
    await ctx.store.releaseLease(g.id, g.lease.holder, g.lease.epoch);
    const a = await acquireAdvanceLease(ctx, g.id, "A", 10000);
    let settled = false;
    const advancing = ctx.store.withGoalTx(g.id, a, async (tx: GoalTx) => { await tx.appendEvents([turn(g.cause)]); });
    void advancing.then(() => { settled = true; }, () => { settled = true; });
    await waitForAdvanceBarrier(enteredPromise, advancing);
    const marked = await ctx.db.owner.query(`SELECT xact_start FROM pg_stat_activity WHERE datname = current_database() AND usename = 'cimedic_app' AND application_name LIKE 'cimedic/adv/${g.id}/%'`);
    expect(marked.rows).toHaveLength(1);
    expect(Number(await ctx.db.owner.scalar("SELECT count(*) FROM pg_locks WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND locktype = 'advisory'"))).toBe(0);
    const other = await ctx.open({ hostId: "B", hooks: {} });
    const args = killArgs(g.id);
    const started = Date.now();
    const killing = other.requestKill(args.goalId, args.actor, args.killId, args.options);
    await sleep(250);
    expect(settled).toBe(false);
    expect(await ctx.db.count(`SELECT count(*) FROM kill_requests WHERE kill_id = '${args.killId}'`)).toBe(1);
    expect(await other.getGoal(g.id)).toMatchObject({ kill_requested: false });
    await killing;
    expect(Date.now() - new Date(marked.rows[0].xact_start).getTime()).toBeGreaterThanOrEqual(1000);
    expect(Date.now() - started).toBeLessThan(2000);
    release();
    await expectFailure(/./, () => advancing);
    expect(await eventCount(ctx.store, g.id)).toBe(2);
    expect((await eventRows(ctx.store, g.id)).filter((e) => e.type === "operator.kill")).toHaveLength(1);
    expect(await other.getGoal(g.id)).toMatchObject({ kill_requested: true });
    const lease = await other.acquireLease(g.id, "B", 10000);
    expect(lease.epoch).toBe(a.epoch + 1);
    await expectFailure("LeaseLost", () => ctx.store.withGoalTx(g.id, a, async () => undefined));
    // The renewal port reports false for a stale epoch (C2-LEASE-04).
    expect(await ctx.store.renewLease(g.id, a.holder, a.epoch, 1000)).toBe(false);
    if (row === "kill-takeover") {
      const normal = await makeGoal(ctx);
      let normalRelease!: () => void;
      const normalGate = new Promise<void>((r) => { normalRelease = r; });
      let normalEntered!: () => void;
      const normalWaiting = new Promise<void>((r) => { normalEntered = r; });
      ctx.hooks.beforeFenceCheck = async () => { normalEntered(); await normalGate; };
      let normalSettled = false;
      const normalAdvancing = inTx(normal, async (tx) => { await tx.appendEvents([turn(normal.cause)]); });
      void normalAdvancing.then(() => { normalSettled = true; }, () => { normalSettled = true; });
      await waitForAdvanceBarrier(normalWaiting, normalAdvancing);
      const acquiring = other.acquireLease(normal.id, "B", 10000);
      await sleep(1000);
      expect(normalSettled).toBe(false);
      normalRelease();
      await normalAdvancing;
      expect(await acquiring).toBeNull();
      expect(await eventCount(ctx.store, normal.id)).toBe(2);
    }
    return;
  }
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let entered!: () => void;
  const enteredPromise = new Promise<void>((r) => { entered = r; });
  ctx.hooks.beforeFenceCheck = async () => { entered(); await gate; };
  const ttl = row === "expires" ? 100 : 10000;
  await ctx.store.releaseLease(g.id, g.lease.holder, g.lease.epoch);
  const a = await acquireAdvanceLease(ctx, g.id, "A", ttl);
  const advancing = ctx.store.withGoalTx(g.id, a, async (tx: GoalTx) => { await tx.appendEvents([turn(g.cause)]); });
  await waitForAdvanceBarrier(enteredPromise, advancing);
  const other = await ctx.open({ hostId: "B", hooks: {} });
  if (row === "valid" || row === "expires") {
    await sleep(150);
    const acquiring = other.acquireLease(g.id, "B", 10000);
    release();
    if (row === "valid") {
      await advancing;
      expect(await acquiring).toBeNull();
      expect(await eventCount(ctx.store, g.id)).toBe(2);
    } else {
      await expectFailure("LeaseLost", () => advancing);
      expect((await acquiring).epoch).toBe(a.epoch + 1);
      expect(await eventCount(ctx.store, g.id)).toBe(1);
    }
  } else if (row === "revoked") {
    await sleep(150);
    const started = Date.now();
    const revoked = await other.revokeLease(g.id, a.holder, a.epoch);
    expect(revoked.epoch).toBe(a.epoch + 1);
    expect(Date.now() - started).toBeLessThan(100);
    release();
    await expectFailure("LeaseLost", () => advancing);
    expect(await eventCount(ctx.store, g.id)).toBe(1);
  }
  release();
}, 120000);

const L4 = "C2-LEASE-04a renew and release outcomes";
it.each(rows(["release", "late", "renew-expired", "heartbeat"]))(`Scenario: ${L4} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  if (row === "heartbeat") {
    await ctx.store.recordHeartbeat("h1");
    expect(await ctx.store.schedulerAlive(30)).toBe(true);
    await sleep(1500);
    expect(await ctx.store.schedulerAlive(1)).toBe(false);
    expect(await ctx.store.renewLease(g.id, g.lease.holder, g.lease.epoch, 10000)).toBe(true);
    expect(await ctx.store.schedulerAlive(30)).toBe(true);
    return;
  }
  if (row === "release") {
    expect(await ctx.store.releaseLease(g.id, g.lease.holder, g.lease.epoch)).toBe(true);
    expect(await ctx.store.acquireLease(g.id, "B", 10000)).not.toBeNull();
  } else if (row === "late") {
    await ctx.store.releaseLease(g.id, g.lease.holder, g.lease.epoch);
    const b = await ctx.store.acquireLease(g.id, "B", 10000);
    expect(await ctx.store.renewLease(g.id, g.lease.holder, g.lease.epoch, 10000)).toBe(false);
    expect(await ctx.store.releaseLease(g.id, g.lease.holder, g.lease.epoch)).toBe(false);
    expect(await ctx.store.acquireLease(g.id, "C", 1000)).toBeNull();
    expect(b).not.toBeNull();
  } else {
    await ctx.store.releaseLease(g.id, g.lease.holder, g.lease.epoch);
    const a = await ctx.store.acquireLease(g.id, "A", 100);
    await sleep(150);
    expect(await ctx.store.renewLease(g.id, "A", a.epoch, 10000)).toBe(false);
  }
}, DB_CASE_MS);

const L5 = "C2-LEASE-05a eligibility";
it.each(rows(["events", "finished", "leased", "idle", "timer", "kill-flag", "needs-turn", "kill-member", "terminal-timer", "kill-pending-leased", "kill-pending-registered", "kill-pending-stopped", "kill-pending-terminal"]))(`Scenario: ${L5} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  if (!["events", "leased", "kill-pending-registered", "kill-pending-terminal"].includes(row)) {
    await inTx(g, async (tx) => {
      await tx.advanceCursor("scheduler", 1);
      await tx.updateGoalProjection({ needs_turn: false });
    });
  }
  if (row === "finished") await finish(g);
  if (row === "leased" || row === "kill-pending-leased") {
    await ctx.store.releaseLease(g.id, g.lease.holder, g.lease.epoch);
    await ctx.store.acquireLease(g.id, "h2", 10000);
  }
  if (row === "timer") await inTx(g, (tx) => tx.scheduleTimer({ key: "goal:wallclock", due_in_ms: 0, purpose: "goal_wallclock", ref: g.id }));
  if (row === "kill-flag" || row === "kill-pending-leased" || row === "kill-pending-stopped") await ctx.db.owner.query(`UPDATE goals SET kill_requested = true WHERE id = '${g.id}'`);
  if (row === "needs-turn") await inTx(g, (tx) => tx.updateGoalProjection({ needs_turn: true }));
  if (row === "kill-member") {
    const args = killArgs("*", "operator:admin");
    ctx.hooks.afterKillStepCommit = async ({ step }: { step: string }) => {
      if (step === "G3") throw new Error("stop before per-member processing");
    };
    await expectFailure("stop before per-member processing", () => ctx.store.requestKill("*", args.actor, args.killId, args.options));
    expect(await ctx.store.listKillPending()).toContain(g.id);
    expect(await ctx.store.listGoalsToAdvance(g.lease.holder, 20)).toContain(g.id);
    expect((await eventRows(ctx.store, g.id)).filter((event) => event.type === "operator.kill")).toHaveLength(0);
    await ctx.store.resumeKill(args.killId);
    expect((await eventRows(ctx.store, g.id)).filter((event) => event.type === "operator.kill")).toHaveLength(1);
    return;
  }
  if (row === "terminal-timer") {
    await inTx(g, (tx) => tx.scheduleTimer({ key: "goal:wallclock", due_in_ms: 0, purpose: "goal_wallclock", ref: g.id }));
    await finish(g, true);
    expect(await ctx.store.listGoalsToAdvance(g.lease.holder, 20)).not.toContain(g.id);
    await expectFailure("GoalTerminal", () => append(g, [draft("timer.fired", { cause: g.cause })]));
    expect(await tableCountSafe(ctx, "timers")).toBe(1);
    return;
  }
  if (row === "kill-pending-stopped") await finish(g, true);
  if (row === "kill-pending-registered" || row === "kill-pending-terminal") {
    if (row === "kill-pending-terminal") {
      const c = await makeCommand(g);
      const claimed = await claim(c);
      await ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [startedDraft(bound(c, claimed))]);
      await finish(g, true, "worker_timeout");
    }
    const args = killArgs(g.id);
    ctx.hooks.afterKillStepCommit = async ({ step }: { step: string }) => { if (step === "K1" || step === "registered") throw new Error("stop after K1"); };
    await expectFailure("stop after K1", () => ctx.store.requestKill(args.goalId, args.actor, args.killId, args.options));
    expect(await ctx.store.listKillPending()).toContain(g.id);
    return;
  }
  const listed = await ctx.store.listGoalsToAdvance(g.lease.holder, 20);
  const expected = ["events", "timer", "kill-flag", "needs-turn"].includes(row);
  expect(listed.includes(g.id)).toBe(expected);
  if (row === "kill-pending-leased") expect(await ctx.store.listKillPending()).toContain(g.id);
  if (row === "kill-pending-stopped") expect(await ctx.store.listKillPending()).not.toContain(g.id);
}, DB_CASE_MS);

async function tableCountSafe(ctx: Ctx, table: string) { return ctx.db.count(`SELECT count(*) FROM ${table}`); }

const TIMER = "C2-TIMER-01a timer lifecycle";
it.each(rows(["fire-once", "restart", "two-goals", "rearm", "cancelled", "armed-noop"]))(`Scenario: ${TIMER} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  if (row === "two-goals") {
    const other = await makeGoal(ctx);
    await inTx(g, (tx) => tx.scheduleTimer({ key: "goal:wallclock", due_in_ms: 100, purpose: "goal_wallclock", ref: g.id }));
    await inTx(other, (tx) => tx.scheduleTimer({ key: "goal:wallclock", due_in_ms: 100, purpose: "goal_wallclock", ref: other.id }));
    await inTx(g, (tx) => tx.cancelTimer("goal:wallclock"));
    await sleep(150);
    expect(await inTx(other, (tx) => tx.dueTimers())).toHaveLength(1);
    expect(await inTx(g, (tx) => tx.dueTimers())).toHaveLength(0);
    return;
  }
  const delay = row === "fire-once" ? 200 : row === "armed-noop" ? 10000 : 100;
  const scheduled = await inTx(g, (tx) => tx.scheduleTimer({ key: "k", due_in_ms: delay, purpose: "goal_wallclock", ref: g.id }));
  expect(scheduled.generation).toBe(1);
  if (row === "armed-noop") {
    const before = await ctx.db.owner.scalar(`SELECT due_at FROM timers WHERE goal_id = '${g.id}' AND key = 'k'`);
    await inTx(g, (tx) => tx.scheduleTimer({ key: "k", due_in_ms: 100, purpose: "goal_wallclock", ref: g.id }));
    expect(await ctx.db.owner.scalar(`SELECT due_at FROM timers WHERE goal_id = '${g.id}' AND key = 'k'`)).toBe(before);
    await sleep(150);
    expect(await inTx(g, (tx) => tx.dueTimers())).toHaveLength(0);
    return;
  }
  if (row === "cancelled") {
    await inTx(g, (tx) => tx.cancelTimer("k"));
    await sleep(150);
    expect(await inTx(g, (tx) => tx.dueTimers())).toHaveLength(0);
    return;
  }
  if (row === "restart") {
    ctx.store = await ctx.restart(ctx.store);
    g.store = ctx.store;
  }
  if (row === "fire-once") expect(await inTx(g, (tx) => tx.dueTimers())).toHaveLength(0);
  await sleep(row === "fire-once" ? 300 : 150);
  const due = await inTx(g, (tx) => tx.dueTimers());
  expect(due).toHaveLength(1);
  if (row === "fire-once" || row === "restart") {
    await inTx(g, (tx) => tx.markTimerFired("k", 1));
    expect(await inTx(g, (tx) => tx.dueTimers())).toHaveLength(0);
  }
  if (row === "rearm") {
    await inTx(g, (tx) => tx.markTimerFired("k", 1));
    const second = await inTx(g, (tx) => tx.scheduleTimer({ key: "k", due_in_ms: 100, purpose: "goal_wallclock", ref: g.id }));
    expect(second.generation).toBe(2);
    await sleep(150);
    await inTx(g, (tx) => tx.markTimerFired("k", 1));
    expect(await inTx(g, (tx) => tx.dueTimers())).toHaveLength(1);
  }
}, DB_CASE_MS);
