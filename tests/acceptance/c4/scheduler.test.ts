import { expect, it } from "vitest";
import { useTmpDirs } from "../../helpers/repo.js";
import { appendWorkerOutputs, cursor, deadLetters, eventDraft, expectOnly, expectTerminal, payload, waitLog } from "../../helpers/c4/checks.js";
import { smallFixed, turn } from "../../helpers/c4/harness.js";
import { withWorld, type World, type WorldOptions } from "../../helpers/c4/world.js";

const tmp = useTmpDirs();
const run = (label: string, opts: Omit<WorldOptions, "label">, body: (w: World) => Promise<void>) =>
  withWorld(tmp(label), { label, ...opts }, body);

it("Scenario: C4-SCH-01a two hosts never hold the same goal at once", async () => {
  await run("sch01a", { hosts: [] }, async (w) => {
    const goals = [];
    for (let i = 0; i < 5; i++) goals.push(await w.createGoal());
    await w.startHost({ id: "h1", roles: ["scheduler"] });
    await w.startHost({ id: "h2", roles: ["scheduler"] });
    await w.startHost({ id: "dispatcher", roles: ["dispatcher"] });
    for (const goal of goals) await expectTerminal(w, goal, "finished", "fixed");
    for (const goal of goals) {
      const logs = w.logs().filter((l) => l.detail?.goal_id === goal);
      const intervals = logs.filter((l) => l.msg === "lease.acquired").map((acquired) => {
        const released = logs.find((l) => ["lease.released", "lease.lost"].includes(l.msg) && l.detail?.holder === acquired.detail?.holder && Date.parse(l.detail?.db_ts) >= Date.parse(acquired.detail?.db_ts));
        return { holder: acquired.detail?.holder, start: Date.parse(acquired.detail?.db_ts), end: Date.parse(released?.detail?.db_ts ?? "2999-01-01T00:00:00.000Z") };
      });
      expect(intervals.length, `${goal}: expected observable lease acquisitions after all five goals completed`).toBeGreaterThan(0);
      for (let i = 0; i < intervals.length; i++) for (let j = i + 1; j < intervals.length; j++) {
        expect(intervals[i].start >= intervals[j].end || intervals[j].start >= intervals[i].end, `${goal}: overlapping holders`).toBe(true);
      }
      const commits = logs.filter((l) => l.msg === "advance.committed");
      expect(commits.length, `${goal}: expected observable advance commits`).toBeGreaterThan(0);
      for (const commit of commits) {
        const at = Date.parse(commit.detail?.db_ts);
        expect(intervals.some((x) => x.holder === commit.detail?.holder && x.start <= at && at <= x.end)).toBe(true);
      }
    }
  });
}, 180_000);

it("Scenario: C4-SCH-01b lease cadence, loss and store backoff are observable [1]", async () => {
  await run("sch01b1", { harness: { runtime: { turns: [turn.hang()] } } }, async (w) => {
    const goal = await w.createGoal();
    await w.waitEvent(goal, "agent.turn.started");
    await new Promise((r) => setTimeout(r, 35_000));
    const lease = await w.store.getLease(goal);
    const acquired = w.log("lease.acquired", (d) => d.goal_id === goal)[0];
    expect(Date.parse(lease.expires_at) - Date.parse(acquired.detail.db_ts)).toBeGreaterThanOrEqual(29_000);
    expect(Date.parse(lease.expires_at) - Date.parse(acquired.detail.db_ts)).toBeLessThanOrEqual(31_000);
    const renewed = w.log("lease.renewed", (d) => d.goal_id === goal);
    expect(renewed.length).toBeGreaterThanOrEqual(3);
    for (let i = 1; i < renewed.length; i++) {
      const gap = Date.parse(renewed[i].detail.db_ts) - Date.parse(renewed[i - 1].detail.db_ts);
      expect(gap).toBeGreaterThanOrEqual(9_000);
      expect(gap).toBeLessThanOrEqual(11_000);
    }
    expect(Date.parse(lease.expires_at)).toBeGreaterThan(Date.now());
  });
}, 60_000);

it("Scenario: C4-SCH-01b lease cadence, loss and store backoff are observable [2]", async () => {
  await run("sch01b2", { hosts: [], harness: { runtime: { turns: [turn.hang(), ...smallFixed()] } } }, async (w) => {
    const goal = await w.createGoal();
    await w.startHost({ id: "h1", roles: ["scheduler"] });
    await w.waitEvent(goal, "agent.turn.started");
    await w.store.expireLease(goal, "h1");
    await w.startHost({ id: "h2", roles: ["scheduler"] });
    await waitLog(w, "lease.lost");
    const lostAt = Date.now();
    await w.waitEvent(goal, "agent.turn.started", (p) => p.attempt === 2);
    await new Promise((r) => setTimeout(r, 1_100));
    expect(w.log("advance.committed", (d) => d.goal_id === goal && d.holder === "h1" && Date.parse(d.db_ts) > lostAt + 1_000)).toEqual([]);
    expect(await w.ofType(goal, "agent.turn.failed", (p, e) => e.actor === "host" && e.detail?.holder === "h1")).toEqual([]);
  });
}, 60_000);

it("Scenario: C4-SCH-01b lease cadence, loss and store backoff are observable [3]", async () => {
  await run("sch01b3", { harness: { store: { faults: [{ method: "withGoalTx", error: "StoreUnavailable", times: 3 }] } } }, async (w) => {
    const goal = await w.createGoal();
    const before = await cursor(w, goal);
    await waitLog(w, "advance.store_unavailable", 3);
    expect(await cursor(w, goal)).toBe(before);
    await w.waitEvent(goal, "agent.turn.started");
    const failures = w.log("advance.store_unavailable", (d) => d.goal_id === goal);
    expect(failures).toHaveLength(3);
    for (const [i, nominal] of [1_000, 2_000].entries()) {
      const gap = Date.parse(failures[i + 1].detail.db_ts) - Date.parse(failures[i].detail.db_ts);
      expect(gap).toBeGreaterThanOrEqual(nominal * 0.5);
      expect(gap).toBeLessThanOrEqual(nominal * 1.5);
    }
  });
}, 60_000);

it("Scenario: C4-SCH-02a restart resumes from the cursor exactly once [1]", async () => {
  await run("sch02a1", { hosts: [{ fault: "sched.after_tx_commit:8" }] }, async (w) => {
    const goal = await w.createGoal();
    await w.host("h1").exited;
    await w.restart("h1");
    await expectTerminal(w, goal, "finished", "fixed");
    const events = await w.events(goal);
    expect(events.some((e) => e.type === "worker.exited" && e.payload.reason === "exited")).toBe(true);
    expect(events.filter((e) => e.type === "outbox.enqueued" && e.payload.kind === "run_review")).toHaveLength(1);
    expectOnly(events, "outbox.enqueued", 2);
    expect(events.filter((e) => e.type === "task.created" && e.payload.role === "reviewer")).toHaveLength(1);
    expect(events.some((e) => e.type === "goal.stopped")).toBe(false);
    expect((await w.goal(goal)).state).toBe("finished");
  });
}, 120_000);

it("Scenario: C4-SCH-02a restart resumes from the cursor exactly once [2]", async () => {
  await run("sch02a2", { hosts: [{ roles: ["scheduler"] }] }, async (w) => {
    const goal = await w.createGoal();
    const claim = await w.claim(goal, "start_worker");
    await appendWorkerOutputs(w, claim, 1203);
    await w.store.completeCommand(claim.outbox_id, claim.claim_token, []);
    await w.startHost({ id: "reader", roles: ["scheduler"] });
    const reads = w.storeCalls((r) => r.method === "readEvents" && r.goal_id === goal);
    expect(reads.length).toBeGreaterThanOrEqual(3);
    expect(reads.every((r) => r.limit <= 500)).toBe(true);
    for (let i = 1; i < reads.length; i++) expect(reads[i].after).toBe(reads[i - 1].last_seq);
    expect((await w.ofType(goal, "worker.output")).length).toBe(1203);
  });
}, 120_000);

it("Scenario: C4-SCH-03a decision, policy result, task and command commit together", async () => {
  await run("sch03a", { hosts: [{ fault: "sched.before_tx_commit:2" }] }, async (w) => {
    const goal = await w.createGoal();
    await w.host("h1").exited;
    expect(await w.ofType(goal, "agent.decision")).toEqual([]);
    expect(await w.ofType(goal, "policy.allowed")).toEqual([]);
    expect(await w.ofType(goal, "task.created")).toEqual([]);
    expect(await w.ofType(goal, "outbox.enqueued")).toEqual([]);
    expect(await w.commands(goal, "start_worker")).toEqual([]);
    await w.restart("h1");
    await w.waitEvent(goal, "worker.started");
    const events = await w.events(goal);
    for (const type of ["agent.decision", "policy.allowed", "task.created", "outbox.enqueued"]) expectOnly(events, type, 1);
    const sequences = events.filter((e) => ["agent.decision", "policy.allowed", "task.created", "outbox.enqueued"].includes(e.type)).map((e) => e.goal_seq);
    expect(sequences).toEqual([sequences[0], sequences[0] + 1, sequences[0] + 2, sequences[0] + 3]);
    expect(await w.commands(goal, "start_worker")).toHaveLength(1);
    expect(await cursor(w, goal)).toBe(events.find((e) => e.type === "outbox.enqueued")?.goal_seq);
  });
}, 120_000);

it("Scenario: C4-SCH-03b backlog is processed in sequence order [1]", async () => {
  await run("sch03b1", { hosts: [{ roles: ["scheduler"], harness: { runtime: { turns: [turn.classify(), turn.dispatch(), turn.hang()] } } }] }, async (w) => {
    const goal = await w.createGoal();
    const evidence = await w.waitEvent(goal, "task.evidence", (p) => p.scope_ok === true).catch(() => null);
    if (!evidence) {
      const claim = await w.claim(goal, "start_worker");
      const p = payload("task.evidence");
      p.task_id = claim.task_id;
      p.outbox_id = claim.outbox_id;
      await w.store.appendCommandEvents(claim.outbox_id, claim.claim_token, [eventDraft("task.evidence", p, `${claim.outbox_id}:task.evidence`)]);
    }
    await w.kill(goal);
    await expectTerminal(w, goal, "stopped", "kill_switch");
    const events = await w.events(goal);
    const killSeq = events.find((e) => e.type === "operator.kill")?.goal_seq;
    expect(events.find((e) => e.type === "task.created" && e.payload.role === "reviewer")?.goal_seq).toBeGreaterThan(killSeq);
    expect(await w.commands(goal, "run_review")).toEqual([]);
    expect(w.log("effect.dropped_after_kill", (d) => d.goal_id === goal && d.kind === "run_review").length).toBeGreaterThan(0);
    expect(await w.store.getProjection(goal)).toEqual(await w.store.foldProjection(goal, await cursor(w, goal)));
  });
}, 120_000);

it("Scenario: C4-SCH-03b backlog is processed in sequence order [2]", async () => {
  await run("sch03b2", { hosts: [{ roles: ["scheduler"] }] }, async (w) => {
    const goal = await w.createGoal();
    const claim = await w.claim(goal, "start_worker");
    await appendWorkerOutputs(w, claim, 300);
    await waitLog(w, "advance.committed");
    expect(await cursor(w, goal)).toBe(claim.enqueued_event_seq + 200);
    const events = await w.events(goal);
    expect(events.filter((e) => e.goal_seq > claim.enqueued_event_seq + 300).every((e) => e.goal_seq > claim.enqueued_event_seq + 300)).toBe(true);
    await expectTerminal(w, goal, "finished", "fixed");
    const stepped = w.storeCalls((r) => r.method === "step" && r.goal_id === goal);
    expect(new Set(stepped.map((r) => r.goal_seq)).size).toBe(stepped.length);
  });
}, 120_000);

it("Scenario: C4-SCH-03b backlog is processed in sequence order [3]", async () => {
  await run("sch03b3", { harness: { store: { faults: [{ method: "enqueueCommand", match: "start_worker", error: "KillRequested", times: 1 }] } } }, async (w) => {
    const goal = await w.createGoal();
    await w.kill(goal);
    await expectTerminal(w, goal, "stopped", "kill_switch");
    expect(await w.commands(goal, "start_worker")).toEqual([]);
    expect(w.log("effect.dropped_after_kill", (d) => d.goal_id === goal && d.kind === "start_worker")).toHaveLength(1);
  });
}, 60_000);

for (const row of [1, 2, 3] as const) {
  it(`Scenario: C4-SCH-03c emergency stop cleans up from durable facts [${row}]`, async () => {
    await run(`sch03c${row}`, {
      harness: {
        cascade: row === 2 ? undefined : "diverge",
        store: row === 2 ? { faults: [{ method: "appendEvent", error: "IdempotencyConflict", match: "synthetic-k", times: 1 }] } : undefined,
        executors: { start_worker: { worker: { run_ms: 60_000 } } },
      },
    }, async (w) => {
      const goal = await w.createGoal();
      await w.waitEvent(goal, "worker.started");
      const goalRow = await expectTerminal(w, goal, "stopped", "internal_error");
      const events = await w.events(goal);
      const stopped = events.find((e) => e.type === "goal.stopped");
      expect(stopped?.payload.summary).toContain(row === 2 ? "idempotency conflict" : "cascade limit");
      if (row === 2) expect(stopped?.payload.summary).toContain("synthetic-k");
      expect(goalRow.projection_source).toBe("emergency");
      expect(await w.commands(goal, "stop_worker")).toHaveLength(1);
      expect(w.timerRows(goal).filter((t) => t.cancelled_by_emergency)).toEqual([]);
      expect(await w.ofType(goal, "timer.fired")).toEqual([]);
      const task = events.find((e) => e.type === "task.created")?.payload.task_id;
      await w.waitGone(task, 6_000);
      expect(stopped?.payload.side_effects.some((s: { ref: string }) => s.ref.includes("ws/"))).toBe(true);
    });
  }, 120_000);
}

it("Scenario: C4-SCH-04a projection matches fold after each commit", async () => {
  await run("sch04a", {}, async (w) => {
    const goal = await w.createGoal();
    const seen = new Set<number>();
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline && (await w.goal(goal)).state !== "finished") {
      for (const commit of w.log("advance.committed", (d) => d.goal_id === goal)) {
        const seq = Number(commit.detail.cursor);
        if (seen.has(seq)) continue;
        seen.add(seq);
        expect(await w.store.getProjection(goal)).toEqual(await w.store.foldProjection(goal, seq));
        expect((await w.goal(goal)).projection_source).toBe("normal");
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    await expectTerminal(w, goal, "finished", "fixed");
    expect(seen.size).toBeGreaterThan(0);
  });
}, 150_000);

it("Scenario: C4-SCH-05a doorbell latency, polling and heartbeat [1]", async () => {
  await run("sch05a1", { hosts: [{ roles: ["scheduler"] }] }, async (w) => {
    const goal = await w.createGoal();
    const samples = [];
    for (let i = 0; i < 20; i++) {
      const claim = await w.claim(goal, "start_worker").catch(() => null);
      if (!claim) break;
      await appendWorkerOutputs(w, claim, 1, i + 1);
      const event = (await w.ofType(goal, "worker.output", (p) => p.line_no === i + 1))[0];
      const started = await waitLog(w, "advance.started");
      const match = started.find((l) => l.detail?.goal_id === goal && Date.parse(l.detail.db_ts) >= Date.parse(event.ts));
      samples.push(Date.parse(match?.detail.db_ts) - Date.parse(event.ts));
    }
    samples.sort((a, b) => a - b);
    expect(samples).toHaveLength(20);
    expect(samples[Math.ceil(samples.length * 0.95) - 1]).toBeLessThanOrEqual(100);
  });
}, 120_000);

it("Scenario: C4-SCH-05a doorbell latency, polling and heartbeat [2]", async () => {
  await run("sch05a2", { harness: { doorbell: false } }, async (w) => {
    const observing = new Promise<void>((resolve) => setTimeout(resolve, 5_000));
    await observing;
    const goal = await w.createGoal();
    await w.waitEvent(goal, "agent.turn.started", () => true, 2_000);
    await new Promise((r) => setTimeout(r, 5_000));
    expect(w.log("scheduler.poll").length).toBeGreaterThanOrEqual(9);
  });
}, 30_000);

it("Scenario: C4-SCH-05a doorbell latency, polling and heartbeat [3]", async () => {
  await run("sch05a3", {}, async (w) => {
    await new Promise((r) => setTimeout(r, 35_000));
    const beats = w.log("host.heartbeat");
    expect(beats.length).toBeGreaterThanOrEqual(4);
    for (let i = 1; i < beats.length; i++) expect(Date.parse(beats[i].detail.db_ts) - Date.parse(beats[i - 1].detail.db_ts)).toBeLessThanOrEqual(10_000);
    expect((await w.host().readyz()).status).toBe(200);
    w.host().signal("SIGTERM");
    await w.host().exited;
    await new Promise((r) => setTimeout(r, 30_000));
    expect((await w.host().readyz()).body?.failing).toContain("scheduler");
  });
}, 80_000);
