import { expect, it } from "vitest";
import { DB_CASE_MS, loadVerifyChain, useC2, type Any } from "../../helpers/c2/store.js";
import type { GoalTx } from "../../../src/orchestration/ports/event-store.js";
import { draft, newTask, outputDraft, receivedDraft, startPayload } from "../../helpers/c2/builders.js";
import { append, bound, claim, claimKind, eventRows, inTx, killArgs, makeCommand, makeGoal, sleep } from "../../helpers/c2/workflow.js";

const c2 = useC2();

it("Scenario: C2-CONC-01a twenty writers and three readers", async () => {
  const verifyChain = await loadVerifyChain();
  for (let attempt = 0; attempt < 3; attempt++) {
    const ctx = await c2.setup({ maxRunningStartWorker: 32 });
    const g = await makeGoal(ctx);
    const commands = [];
    const fixture = await makeGoal(ctx);
    for (let i = 0; i < 20; i++) {
      const c = await makeCommand(fixture);
      await ctx.db.owner.query(`UPDATE outbox SET goal_id = '${g.id}' WHERE id = '${c.outbox}'`);
      c.goal = g;
      c.cause = g.cause;
      const claimed = await claim(c, `writer-${i}`);
      commands.push({ c, claimed });
    }
    const cursors = [1, 1, 1];
    let writing = true;
    const readers = cursors.map((_, reader) => (async () => {
      while (writing || cursors[reader] < 1001) {
        const response = await ctx.store.readEvents(g.id, cursors[reader], 500);
        const events = Array.isArray(response) ? response : response.events;
        if (events.length) {
          expect(events[0].goal_seq).toBe(cursors[reader] + 1);
          events.forEach((e: Any, i: number) => expect(e.goal_seq).toBe(cursors[reader] + i + 1));
          cursors[reader] = events.at(-1).goal_seq;
        } else await sleep(5);
      }
    })());
    const writers = commands.map(({ c, claimed }, writer) => (async () => {
      for (let i = 0; i < 50; i++) await ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [outputDraft(bound(c, claimed), writer * 50 + i + 1)]);
    })());
    await Promise.all(writers);
    writing = false;
    await Promise.all(readers);
    expect(cursors).toEqual([1001, 1001, 1001]);
    const snapshot = await ctx.store.readSnapshot(g.id);
    expect(snapshot.events.map((e: Any) => e.goal_seq)).toEqual(Array.from({ length: 1001 }, (_, i) => i + 1));
    expect(verifyChain(g.id, snapshot.events, snapshot.head).ok).toBe(true);
  }
}, 300000);

it("Scenario: C2-CONC-01b interleaving forced at sequence allocation", async () => {
  for (let attempt = 0; attempt < 3; attempt++) {
    const ctx = await c2.setup();
    const g = await makeGoal(ctx);
    const one = await makeCommand(g);
    const c1 = await claim(one, "W1");
    const two = await makeCommand(g);
    const claimedTwo = await claim(two, "W2");
    const writerTwo = await ctx.open({ appName: "c2-sequence-w2" });
    let entered!: () => void;
    const waiting = new Promise<void>((r) => { entered = r; });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let calls = 0;
    ctx.hooks.afterSeqAllocated = async () => { calls += 1; if (calls === 1) { entered(); await gate; } };
    const first = ctx.store.appendCommandEvents(one.outbox, c1.claim_token, [outputDraft(bound(one, c1))]);
    await Promise.race([waiting, first.then(() => { throw new Error("first writer committed before the allocation hook"); })]);
    const second = writerTwo.appendCommandEvents(two.outbox, claimedTwo.claim_token, [outputDraft(bound(two, claimedTwo))]);
    try {
      let blocked = false;
      for (let check = 0; check < 70 && !blocked; check++) {
        const observed = await ctx.db.owner.query(`SELECT cardinality(pg_blocking_pids(pid)) > 0 AS blocked
          FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'c2-sequence-w2'`);
        blocked = observed.rows.some((session: Any) => session.blocked === true || session.blocked === "t");
        if (!blocked) await sleep(20);
      }
      expect(blocked, "W2 waits on the open W1 database transaction").toBe(true);
    } finally {
      release();
    }
    const [a, b] = await Promise.all([first, second]);
    expect(b[0].goal_seq).toBe(a[0].goal_seq + 1);
    expect(b[0].ts >= a[0].ts).toBe(true);
  }
}, 120000);

it("Scenario: C2-CONC-02a alternating holders with increasing epochs", async () => {
  for (let attempt = 0; attempt < 3; attempt++) {
    const seed = 20261128;
    console.log(`C2-CONC-02a seed=${seed} attempt=${attempt + 1}`);
    const ctx = await c2.setup();
    const g = await makeGoal(ctx);
    await ctx.store.releaseLease(g.id, g.lease.holder, g.lease.epoch);
    const records: Array<{ seq: number; holder: string; epoch: number }> = [];
    for (let round = 0; round < 60; round++) {
      const holder = ["A", "B"][(round + seed) % 2];
      const lease = await ctx.store.acquireLease(g.id, holder, 200);
      if (!lease) { await sleep(220); continue; }
      const rows = await ctx.store.withGoalTx(g.id, { holder, epoch: lease.epoch }, (tx: GoalTx) => tx.appendEvents([draft("agent.turn.started", { cause: g.cause })]));
      records.push({ seq: rows[0].goal_seq, holder, epoch: lease.epoch });
      if (round % 2 === 0) await ctx.store.releaseLease(g.id, holder, lease.epoch);
      else await sleep(220);
      if (records.filter((r) => r.holder === "A").length >= 5 && records.filter((r) => r.holder === "B").length >= 5) break;
    }
    expect(records.filter((r) => r.holder === "A").length).toBeGreaterThanOrEqual(5);
    expect(records.filter((r) => r.holder === "B").length).toBeGreaterThanOrEqual(5);
    const events = await eventRows(ctx.store, g.id);
    for (const record of records) expect(events.find((e) => e.goal_seq === record.seq)).toBeTruthy();
    records.forEach((record, i) => {
      const previous = records[i - 1];
      if (previous && previous.holder !== record.holder) expect(record.epoch).toBeGreaterThan(previous.epoch);
      for (const other of records) if (other.epoch === record.epoch) expect(other.holder).toBe(record.holder);
    });
  }
}, 300000);

it("Scenario: C2-CONC-03a concurrent variants pass together", async () => {
  for (let attempt = 0; attempt < 3; attempt++) {
    const ctx = await c2.setup();
    const other = await c2.setup({ maxRunningStartWorker: 1 });
    const admissionStore = await ctx.open({ tenant: "concurrent-admission" });
    const killStore = await ctx.open({ tenant: "concurrent-kill" });
    const globalStore = await ctx.open({ tenant: "concurrent-global" });
    const errors: unknown[] = [];
    const guard = (p: Promise<unknown>) => p.catch((e: unknown) => { errors.push(e); });
    const admission = (async () => {
      const results = await Promise.allSettled([0, 1].map((i) => admissionStore.createGoal({ draft: receivedDraft({ externalRef: `concurrent-admission-${attempt}-${i}` }), artifacts: [] }, { max_active: 1 })));
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    })();
    const claims = (async () => {
      const g = await makeGoal(ctx);
      for (let i = 0; i < 5; i++) await makeCommand(g);
      const [a, b] = await Promise.all([claimKind(ctx.store, "start_worker", "A"), claimKind(ctx.store, "start_worker", "B")]);
      expect([...a, ...b]).toHaveLength(5);
    })();
    const killEnqueue = (async () => {
      const g = await makeGoal({ ...ctx, store: killStore });
      const c = await makeCommand(g);
      const args = killArgs(g.id);
      await killStore.requestKill(args.goalId, args.actor, args.killId, args.options);
      expect(await killStore.findCommandByIdemKey(`stop_worker:${c.task}:kill`)).toBeTruthy();
    })();
    const global = (async () => {
      const g = await makeGoal({ ...ctx, store: globalStore });
      const c = await makeCommand(g);
      const claimed = await claim(c);
      const args = killArgs("*", "operator:admin");
      await globalStore.requestKill("*", args.actor, args.killId, args.options);
      expect((await globalStore.beginSpawn(c.outbox, claimed.claim_token)).reason).toBe("kill_requested");
    })();
    const bulkhead = (async () => {
      const g = await makeGoal(other);
      await makeCommand(g);
      await makeCommand(g);
      const [a, b] = await Promise.all([claimKind(other.store, "start_worker", "A"), claimKind(other.store, "start_worker", "B")]);
      expect([...a, ...b]).toHaveLength(1);
    })();
    await Promise.all([admission, claims, killEnqueue, global, bulkhead].map(guard));
    await Promise.all([ctx.store, other.store, admissionStore, killStore, globalStore].map((store) => store.dispose()));
    expect(errors.map((e) => String(e))).toEqual([]);
    expect(errors.some((e) => e?.code === "40P01")).toBe(false);
  }
}, 300000);
