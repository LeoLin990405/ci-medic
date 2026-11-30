import { expect, it } from "vitest";
import { DB_CASE_MS, useC2 } from "../../helpers/c2/store.js";
import { newTask, reviewPayload, startPayload, stopPayload } from "../../helpers/c2/builders.js";
import { begin, claim, expectFailure, finish, inTx, killArgs, makeCommand, makeGoal, makeStop, readCommand, sleep } from "../../helpers/c2/workflow.js";
import { lit } from "../../helpers/c2/pg.js";

const c2 = useC2();
const rows = (names: string[]) => names.map((row) => ({ row }));

const ENQUEUE = "C2-CMD-06a enqueue guard outcomes";
it.each(rows(["killed-start", "killed-review", "killed-stop", "member", "terminal"]))(`Scenario: ${ENQUEUE} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  if (row === "member") {
    const args = killArgs("*", "operator:admin");
    await ctx.store.requestKill("*", args.actor, args.killId, args.options);
  } else if (row === "terminal") await finish(g, true);
  else {
    const args = killArgs(g.id);
    await ctx.store.requestKill(args.goalId, args.actor, args.killId, args.options);
  }
  const kind = row === "killed-review" ? "run_review" : row === "killed-stop" ? "stop_worker" : "start_worker";
  const task = newTask();
  const payload = kind === "stop_worker" ? stopPayload(task) : kind === "run_review" ? reviewPayload(task, [newTask()]) : startPayload(task);
  const operation = () => inTx(g, (tx) => tx.enqueueCommand({ kind, task_id: task, payload, idem_key: `${kind}:${task}` }));
  if (row === "killed-stop") expect(await operation()).toBeTruthy();
  else await expectFailure(row === "terminal" ? "GoalTerminal" : "KillRequested", operation);
}, DB_CASE_MS);

it("Scenario: C2-CMD-06b kill racing an enqueue is serialized", async () => {
  const ctx = await c2.setup();
  for (const order of ["enqueue-first", "kill-first"]) {
    const g = await makeGoal(ctx);
    const task = newTask();
    const args = killArgs(g.id);
    if (order === "enqueue-first") {
      let entered!: () => void;
      const waiting = new Promise<void>((r) => { entered = r; });
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      ctx.hooks.beforeCommit = async () => { entered(); await gate; };
      const enqueue = inTx(g, (tx) => tx.enqueueCommand({ kind: "start_worker", task_id: task, payload: startPayload(task), idem_key: `start_worker:${task}` }));
      await waiting;
      const other = await ctx.open({ hostId: "killer", hooks: {} });
      const killing = other.requestKill(args.goalId, args.actor, args.killId, args.options);
      release();
      await enqueue;
      await killing;
      expect(await ctx.store.findCommandByIdemKey(`start_worker:${task}`)).toBeTruthy();
      expect(await ctx.store.findCommandByIdemKey(`stop_worker:${task}:kill`)).toBeTruthy();
    } else {
      await ctx.store.requestKill(args.goalId, args.actor, args.killId, args.options);
      await expectFailure("KillRequested", () => inTx(g, (tx) => tx.enqueueCommand({ kind: "start_worker", task_id: task, payload: startPayload(task), idem_key: `start_worker:${task}` })));
      expect(await ctx.store.findCommandByIdemKey(`start_worker:${task}`)).toBeNull();
    }
  }
}, DB_CASE_MS);

const SPAWN = "C2-CMD-09a begin spawn outcomes";
it.each(rows(["ok", "again", "budget", "killed", "member", "expired", "stop-exists", "terminal", "review-ok", "wrong-kind"]))(`Scenario: ${SPAWN} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  const g = await makeGoal(ctx, { maxWorkerRuns: 2 });
  if (row === "member") {
    const c = await makeCommand(g);
    const claimed = await claim(c);
    const args = killArgs("*", "operator:admin");
    await ctx.store.requestKill("*", args.actor, args.killId, args.options);
    expect(await begin(c, claimed)).toEqual({ ok: false, reason: "kill_requested" });
    return;
  }
  if (row === "wrong-kind") {
    const stop = await makeStop(g, newTask());
    const claimed = await claim(stop);
    expect(await begin(stop, claimed)).toEqual({ ok: false, reason: "wrong_kind" });
    return;
  }
  const c = await makeCommand(g, row === "review-ok" ? "run_review" : "start_worker");
  const claimed = await claim(c, "A", row === "expired" ? 50 : 60000);
  if (row === "ok" || row === "again") await inTx(g, (tx) => tx.updateGoalProjection({ spent: { tokens: 0, agent_turns: 0, worker_runs: 1, wall_clock_s: 0 } }));
  if (row === "budget") await inTx(g, (tx) => tx.updateGoalProjection({ spent: { tokens: 0, agent_turns: 0, worker_runs: 2, wall_clock_s: 0 } }));
  if (row === "expired") await sleep(80);
  if (row === "killed") {
    const args = killArgs(g.id);
    await ctx.store.requestKill(args.goalId, args.actor, args.killId, args.options);
  }
  if (row === "stop-exists") {
    const stop = await makeStop(g, c.task);
    const sc = await claim(stop);
    await ctx.store.completeCommand(stop.outbox, sc.claim_token, []);
  }
  if (row === "terminal") await finish(g, true);
  const first = await begin(c, claimed);
  if (row === "ok") {
    expect(first).toMatchObject({ ok: true });
    expect(await readCommand(c)).toMatchObject({ state: "running" });
    const persisted = await ctx.db.owner.query(`SELECT spawn_intent_at, spawn_host FROM outbox WHERE id = ${lit(c.outbox)} AND tenant_id = 'default'`);
    expect(persisted.rows[0]).toMatchObject({ spawn_intent_at: expect.anything(), spawn_host: "host-a" });
  }
  if (row === "again") {
    expect(first).toMatchObject({ ok: true });
    const at = (await readCommand(c)).spawn_intent_at;
    expect(await begin(c, claimed)).toMatchObject({ ok: true, already: true });
    expect((await readCommand(c)).spawn_intent_at).toEqual(at);
  }
  if (row === "budget") expect(first).toEqual({ ok: false, reason: "budget_exhausted" });
  if (row === "killed" || row === "member") expect(first).toEqual({ ok: false, reason: "kill_requested" });
  if (row === "expired") expect(first).toEqual({ ok: false, reason: "not_live" });
  if (row === "stop-exists") expect(first).toEqual({ ok: false, reason: "stop_requested" });
  if (row === "terminal") expect(first).toEqual({ ok: false, reason: "goal_terminal" });
  if (row === "review-ok") expect(first).toMatchObject({ ok: true });
  if (!first.ok) expect((await readCommand(c)).spawn_intent_at).toBeFalsy();
}, DB_CASE_MS);

const RACE = "C2-CMD-09b kill racing begin spawn is strictly ordered";
it.each(rows(["single-kill-first", "spawn-first", "global-waits", "global-first", "enqueue-vs-global"]))(`Scenario: ${RACE} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);
  const c = await makeCommand(g);
  const claimed = await claim(c);
  if (row === "single-kill-first" || row === "spawn-first") {
    const args = killArgs(g.id);
    if (row === "single-kill-first") {
      await ctx.store.requestKill(args.goalId, args.actor, args.killId, args.options);
      expect(await begin(c, claimed)).toEqual({ ok: false, reason: "kill_requested" });
    } else {
      expect(await begin(c, claimed)).toMatchObject({ ok: true });
      await ctx.store.requestKill(args.goalId, args.actor, args.killId, args.options);
      expect(await ctx.store.findCommandByIdemKey(`stop_worker:${c.task}:kill`)).toBeTruthy();
    }
    return;
  }
  const args = killArgs("*", "operator:admin");
  if (row === "global-first") {
    const review = await makeCommand(g, "run_review", newTask(), [c.task]);
    const rc = await claim(review);
    await ctx.store.requestKill("*", args.actor, args.killId, args.options);
    expect(await begin(c, claimed)).toEqual({ ok: false, reason: "kill_requested" });
    expect(await begin(review, rc)).toEqual({ ok: false, reason: "kill_requested" });
    return;
  }
  const other = await ctx.open({ hostId: "global-killer", hooks: {} });
  if (row === "global-waits") {
    await ctx.db.owner.query("BEGIN");
    try {
      await ctx.db.owner.query(`SELECT id FROM goals WHERE id = ${lit(g.id)} AND tenant_id = 'default' FOR UPDATE`);
      const spawning = begin(c, claimed);
      const lockWaitUntil = Date.now() + 1500;
      let blocked = false;
      while (Date.now() < lockWaitUntil) {
        blocked = Number(await ctx.db.owner.scalar("SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0")) > 0;
        if (blocked) break;
        await sleep(10);
      }
      if (!blocked) {
        await ctx.db.owner.query("COMMIT");
        await spawning;
        throw new Error("beginSpawn was not observed waiting on the held Goal row before global kill started");
      }
      const killing = other.requestKill("*", args.actor, args.killId, args.options);
      await sleep(100);
      expect((await other.getGoal(g.id)).kill_requested).toBe(false);
      await ctx.db.owner.query("COMMIT");
      expect(await spawning).toMatchObject({ ok: true });
      await killing;
    } catch (error) {
      await ctx.db.owner.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
    expect(await other.getGoal(g.id)).toMatchObject({ kill_requested: true });
    expect(await ctx.store.findCommandByIdemKey(`stop_worker:${c.task}:kill`)).toBeTruthy();
  } else {
    let entered!: () => void;
    const waiting = new Promise<void>((r) => { entered = r; });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    ctx.hooks.beforeCommit = async () => { entered(); await gate; };
    const task = newTask();
    const enqueue = inTx(g, (tx) => tx.enqueueCommand({ kind: "start_worker", task_id: task, payload: startPayload(task), idem_key: `start_worker:${task}` }));
    await waiting;
    const killing = other.requestKill("*", args.actor, args.killId, args.options);
    release();
    await enqueue;
    await killing;
    expect(await ctx.store.findCommandByIdemKey(`stop_worker:${task}:kill`)).toBeTruthy();
    expect(await begin(c, claimed)).toEqual({ ok: false, reason: "kill_requested" });
  }
}, DB_CASE_MS);
