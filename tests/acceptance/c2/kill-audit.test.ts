import { expect, it } from "vitest";
import { DB_CASE_MS, useC2, type Any, type Ctx } from "../../helpers/c2/store.js";
import { draft, newKillId, newRequest, newTask, startedDraft, startPayload } from "../../helpers/c2/builders.js";
import { append, begin, bound, claim, eventRows, expectFailure, finish, inTx, killArgs, makeCommand, makeGoal, makeStop, sleep, tableCount, type GoalFixture } from "../../helpers/c2/workflow.js";

const c2 = useC2();
const rows = (names: string[]) => names.map((row) => ({ row }));

const SINGLE = "C2-KILL-01a single-goal kill outcomes";
it.each(rows(["running", "repeat", "other-target", "other-actor", "terminal-idle", "terminal-live", "with-normal-stop"]))(`Scenario: ${SINGLE} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  let tasks: Any[] = [];
  if (["running", "terminal-live", "with-normal-stop"].includes(row)) {
    const first = await makeCommand(g);
    const firstClaim = await claim(first);
    await ctx.store.appendCommandEvents(first.outbox, firstClaim.claim_token, [startedDraft(bound(first, firstClaim))]);
    tasks.push(first);
    if (row === "running") {
      const second = await makeCommand(g);
      await claim(second);
      const third = await makeCommand(g);
      tasks.push(second, third);
    }
  }
  if (row === "terminal-idle") await finish(g);
  if (row === "terminal-live") await finish(g, true, "worker_timeout");
  if (row === "with-normal-stop") await makeStop(g, tasks[0].task, false, "timeout");
  const args = killArgs(g.id, row === "other-actor" ? "operator:operator" : "operator:operator");
  if (row === "repeat") {
    await ctx.store.requestKill(args.goalId, args.actor, args.killId, args.options);
    await ctx.store.requestKill(args.goalId, args.actor, args.killId, args.options);
    expect((await eventRows(ctx.store, g.id)).filter((e) => e.type === "operator.kill")).toHaveLength(1);
    expect(await tableCount(ctx, "operator_audit")).toBe(1);
    return;
  }
  if (row === "other-target") {
    const other = await makeGoal(ctx);
    await ctx.store.requestKill(args.goalId, args.actor, args.killId, args.options);
    await expectFailure("IdempotencyConflict", () => ctx.store.requestKill(other.id, args.actor, args.killId, { ...args.options, audit: { ...args.options.audit, target: other.id } }));
    return;
  }
  if (row === "other-actor") {
    await ctx.store.requestKill(args.goalId, args.actor, args.killId, args.options);
    await expectFailure("IdempotencyConflict", () => ctx.store.requestKill(g.id, "operator:admin", args.killId, { ...args.options, audit: { ...args.options.audit, role: "admin" } }));
    return;
  }
  await ctx.store.requestKill(args.goalId, args.actor, args.killId, args.options);
  expect(await ctx.store.getGoal(g.id)).toMatchObject({ kill_requested: true });
  expect((await eventRows(ctx.store, g.id)).filter((e) => e.type === "operator.kill")).toHaveLength(1);
  expect(await tableCount(ctx, "operator_audit")).toBe(1);
  if (row === "running") {
    for (const c of tasks) expect(await ctx.store.findCommandByIdemKey(`stop_worker:${c.task}:kill`)).toBeTruthy();
    expect(await ctx.store.renewLease(g.id, g.lease.holder, g.lease.epoch, 10000)).toBe(true);
  }
  if (row === "terminal-idle") {
    expect(await ctx.store.getGoal(g.id)).toMatchObject({ state: "finished", outcome: "fixed" });
    expect(await tableCount(ctx, "outbox")).toBe(0);
  }
  if (row === "terminal-live") {
    expect(await ctx.store.getGoal(g.id)).toMatchObject({ state: "stopped", stop_reason: "worker_timeout" });
    expect(await ctx.store.findCommandByIdemKey(`stop_worker:${tasks[0].task}:kill`)).toBeTruthy();
  }
  if (row === "with-normal-stop") {
    expect(await ctx.store.findCommandByIdemKey(`stop_worker:${tasks[0].task}`)).toBeTruthy();
    expect(await ctx.store.findCommandByIdemKey(`stop_worker:${tasks[0].task}:kill`)).toBeTruthy();
  }
}, DB_CASE_MS);

async function stoppedLive(ctx: Ctx): Promise<GoalFixture> {
  const g = await makeGoal(ctx);
  const c = await makeCommand(g);
  const claimed = await claim(c);
  await ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [startedDraft(bound(c, claimed))]);
  await finish(g, true, "worker_timeout");
  return g;
}

const GLOBAL = "C2-KILL-02a global kill reaches every member with one audit row";
it.each(rows(["members", "all-members", "create-first", "register-first", "member-takeover"]))(`Scenario: ${GLOBAL} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  if (row === "member-takeover") {
    const args = killArgs("*", "operator:admin");
    ctx.hooks.afterKillStepCommit = async ({ step }: { step: string }) => { if (step === "G1" || step === "registered") throw new Error("after G1"); };
    await expectFailure("after G1", () => ctx.store.requestKill("*", args.actor, args.killId, args.options));
    delete ctx.hooks.afterKillStepCommit;
    const b = await makeGoal(ctx);
    let entered!: () => void;
    const waiting = new Promise<void>((r) => { entered = r; });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    ctx.hooks.beforeCommit = async () => { entered(); await gate; };
    const advancing = inTx(b, async (tx) => { await tx.appendEvents([draft("agent.turn.started", { cause: b.cause })]); });
    await waiting;
    const other = await ctx.open({ hostId: "killer", hooks: {} });
    const started = Date.now();
    await other.resumeKill(args.killId);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await other.getGoal(b.id)).toMatchObject({ kill_requested: true });
    release();
    await expectFailure(/./, () => advancing);
    expect((await eventRows(other, b.id)).filter((e) => e.type === "agent.turn.started")).toHaveLength(0);
    return;
  }
  if (row === "register-first") {
    const args = killArgs("*", "operator:admin");
    let entered!: () => void;
    const waiting = new Promise<void>((r) => { entered = r; });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const killer = await ctx.open({ hostId: "killer", hooks: { afterGlobalMembersSelected: async () => { entered(); await gate; } } });
    const killing = killer.requestKill("*", args.actor, args.killId, args.options);
    await waiting;
    const creating = makeGoal(ctx, { externalRef: "after-register-0001" });
    await sleep(100);
    release();
    await killing;
    const b = await creating;
    const command = await makeCommand(b);
    const claimed = await claim(command);
    expect(await killer.getGoal(b.id)).toMatchObject({ kill_requested: false });
    expect(await begin(command, claimed)).toMatchObject({ ok: true });
    return;
  }
  const active = await Promise.all([makeGoal(ctx), makeGoal(ctx), makeGoal(ctx)]);
  const idle = await makeGoal(ctx);
  await finish(idle);
  const live = await stoppedLive(ctx);
  const members = [...active, live];
  let spawn: Any;
  if (row === "create-first") {
    spawn = await makeCommand(active[0]);
    spawn.claimed = await claim(spawn);
  }
  const args = killArgs("*", "operator:admin");
  const commits: number[] = [];
  ctx.hooks.afterKillMemberCommit = async () => { commits.push(Date.now()); };
  const started = Date.now();
  const result = await ctx.store.requestKill("*", args.actor, args.killId, args.options);
  if (row === "create-first") expect(await begin(spawn, spawn.claimed)).toEqual({ ok: false, reason: "kill_requested" });
  expect(new Set(result.goal_ids)).toEqual(new Set(members.map((g) => g.id)));
  expect(await tableCount(ctx, "operator_audit")).toBe(1);
  for (const g of members) {
    expect(await ctx.store.getGoal(g.id)).toMatchObject({ kill_requested: true });
    expect((await eventRows(ctx.store, g.id)).filter((e) => e.type === "operator.kill" && e.payload.scope === "global")).toHaveLength(1);
  }
  expect(await ctx.store.getGoal(idle.id)).toMatchObject({ kill_requested: false });
  expect((await eventRows(ctx.store, idle.id)).filter((e) => e.type === "operator.kill")).toHaveLength(0);
  expect(await ctx.store.getGoal(live.id)).toMatchObject({ state: "stopped", stop_reason: "worker_timeout" });
  if (row === "members") expect(Math.max(...commits) - started).toBeLessThan(1000);
}, DB_CASE_MS);

it("Scenario: C2-KILL-02b members are killed from registration on", async () => {
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  const worker = await makeCommand(g);
  const wc = await claim(worker);
  const review = await makeCommand(g, "run_review", newTask(), [worker.task]);
  const rc = await claim(review);
  const args = killArgs("*", "operator:admin");
  ctx.hooks.afterKillStepCommit = async ({ step }: { step: string }) => { if (step === "G3" || step === "effective") throw new Error("after G3"); };
  await expectFailure("after G3", () => ctx.store.requestKill("*", args.actor, args.killId, args.options));
  expect(await ctx.store.getGoal(g.id)).toMatchObject({ kill_requested: true });
  const task = newTask();
  await expectFailure("KillRequested", () => inTx(g, (tx) => tx.enqueueCommand({ kind: "start_worker", task_id: task, payload: startPayload(task), idem_key: `start_worker:${task}` })));
  expect(await begin(worker, wc)).toEqual({ ok: false, reason: "kill_requested" });
  expect(await begin(review, rc)).toEqual({ ok: false, reason: "kill_requested" });
  expect(await ctx.store.assertCommandLive(worker.outbox, wc.claim_token)).toMatchObject({ kill_requested: true });
}, DB_CASE_MS);

it("Scenario: C2-KILL-02c G2 recovery keeps later creates outside the fixed member set", async () => {
  const ctx = await c2.setup();
  const member = await makeGoal(ctx);
  const args = killArgs("*", "operator:admin");
  ctx.hooks.afterKillStepCommit = async ({ step }: { step: string }) => { if (step === "G2") throw new Error("after G2"); };
  await expectFailure("after G2", () => ctx.store.requestKill("*", args.actor, args.killId, args.options));
  delete ctx.hooks.afterKillStepCommit;

  const incomplete = await ctx.store.listIncompleteKills();
  expect(incomplete.find((kill: Any) => kill.kill_id === args.killId)).toMatchObject({ state: "members_fixed", pending_goal_ids: [member.id] });
  const later = makeGoal(ctx, { externalRef: "after-g2-fixed-members-0001" });
  const resumer = await ctx.open({ hostId: "g2-resumer", hooks: {} });
  await Promise.all([resumer.resumeKill(args.killId), later]);

  expect(await tableCount(ctx, "operator_audit")).toBe(1);
  expect((await eventRows(resumer, member.id)).filter((event) => event.type === "operator.kill")).toHaveLength(1);
  expect(await resumer.getGoal(member.id)).toMatchObject({ kill_requested: true });
  expect(await resumer.getGoal((await later).id)).toMatchObject({ kill_requested: false });
  expect(await ctx.store.listIncompleteKills()).toEqual([]);
}, DB_CASE_MS);

const RESUME = "C2-KILL-02c resume without a client retry completes the set";
it.each(rows(["after-g4-partial", "after-g1", "after-k1-terminal-live"]))(`Scenario: ${RESUME} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  const g = row === "after-k1-terminal-live" ? await stoppedLive(ctx) : await makeGoal(ctx);
  const args = killArgs(row === "after-k1-terminal-live" ? g.id : "*", row === "after-k1-terminal-live" ? "operator:operator" : "operator:admin");
  const stopAfter = row === "after-g1" ? ["G1", "registered"] : row === "after-g4-partial" ? ["G3", "effective"] : ["K1", "registered"];
  ctx.hooks.afterKillStepCommit = async ({ step }: { step: string }) => { if (stopAfter.includes(step)) throw new Error(`after ${step}`); };
  await expectFailure(`after ${stopAfter[0]}`, () => ctx.store.requestKill(args.goalId, args.actor, args.killId, args.options));
  delete ctx.hooks.afterKillStepCommit;
  const later = row === "after-k1-terminal-live" ? null : await makeGoal(ctx, { externalRef: `later-${row}-0001` });
  ctx.store = await ctx.restart(ctx.store);
  g.store = ctx.store;
  const pending = await ctx.store.listIncompleteKills();
  expect(pending.map((k: Any) => k.kill_id)).toContain(args.killId);
  expect(pending.find((k: Any) => k.kill_id === args.killId)?.state).toBe(row === "after-g4-partial" ? "effective" : "registered");
  if (row === "after-k1-terminal-live") expect(await ctx.store.listKillPending()).toContain(g.id);
  const other = await ctx.open({ hostId: "resume-b", hooks: {} });
  await Promise.all([ctx.store.resumeKill(args.killId), other.resumeKill(args.killId)]);
  expect(await tableCount(ctx, "operator_audit")).toBe(1);
  expect((await eventRows(ctx.store, g.id)).filter((e) => e.type === "operator.kill")).toHaveLength(1);
  if (row === "after-k1-terminal-live") {
    const taskId = (await eventRows(ctx.store, g.id)).find((e) => e.type === "worker.started").payload.task_id;
    expect(await ctx.store.findCommandByIdemKey(`stop_worker:${taskId}:kill`)).toBeTruthy();
    expect(await ctx.store.getGoal(g.id)).toMatchObject({ state: "stopped", stop_reason: "worker_timeout", kill_requested: true });
  } else if (row === "after-g1") {
    expect((await eventRows(ctx.store, later.id)).filter((e) => e.type === "operator.kill")).toHaveLength(1);
  } else {
    expect((await eventRows(ctx.store, later.id)).filter((e) => e.type === "operator.kill")).toHaveLength(0);
  }
  await ctx.store.resumeKill(args.killId);
  await expectFailure("GoalNotFound", () => ctx.store.resumeKill(newKillId()));
}, DB_CASE_MS);

it("Scenario: C2-KILL-02d member finishing before processing is only recorded", async () => {
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  const args = killArgs("*", "operator:admin");
  ctx.hooks.afterKillStepCommit = async ({ step }: { step: string }) => { if (step === "G3" || step === "effective") throw new Error("after G3"); };
  await expectFailure("after G3", () => ctx.store.requestKill("*", args.actor, args.killId, args.options));
  delete ctx.hooks.afterKillStepCommit;
  await finish(g);
  await ctx.store.resumeKill(args.killId);
  expect((await eventRows(ctx.store, g.id)).filter((e) => e.type === "operator.kill")).toHaveLength(1);
  expect(await ctx.store.getGoal(g.id)).toMatchObject({ state: "finished", outcome: "fixed" });
  expect(await tableCount(ctx, "outbox")).toBe(0);
}, DB_CASE_MS);

const AUDIT = "C2-AUD-01a audit rows recorded and immutable";
it.each(rows(["record", "update", "delete", "truncate"]))(`Scenario: ${AUDIT} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  const killId = newKillId();
  const requestId = newRequest();
  await ctx.store.recordOperatorAction({ role: "admin", action: "kill_global", target: "*", request_id: requestId, kill_id: killId });
  if (row === "record") {
    const rows = await ctx.db.owner.query("SELECT role, action, target, request_id, kill_id, ts FROM operator_audit");
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toMatchObject({ role: "admin", action: "kill_global", target: "*", request_id: requestId, kill_id: killId });
    expect(rows.rows[0].ts).toBeTruthy();
    return;
  }
  const app = await ctx.db.app();
  const sql = row === "update" ? "UPDATE operator_audit SET action = 'x'" : row === "delete" ? "DELETE FROM operator_audit" : "TRUNCATE operator_audit";
  const e = await expectFailure("42501", () => app.query(sql));
  expect(e.error.code).toBe("42501");
  app.close();
}, DB_CASE_MS);
