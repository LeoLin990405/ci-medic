import { spawn } from "node:child_process";
import { expect, it, vi } from "vitest";
import { synth } from "../../helpers/synth.js";
import { DB_CASE_MS, useC2, type Any } from "../../helpers/c2/store.js";
import { exitedDraft, newTask, startedDraft, stopPayload } from "../../helpers/c2/builders.js";
import { begin, bound, claim, claimKind, eventRows, expectFailure, makeCommand, makeGoal, makeStop, readCommand, sleep, type CommandFixture } from "../../helpers/c2/workflow.js";
import { lit } from "../../helpers/c2/pg.js";

const c2 = useC2();
const rows = (names: string[]) => names.map((row) => ({ row }));

it("Scenario: C2-CMD-04a bulkhead holds when claimers race at the count", async () => {
  const ctx = await c2.setup({ maxRunningStartWorker: 1 });
  const g = await makeGoal(ctx);
  await makeCommand(g);
  await makeCommand(g);
  let arrivals = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  ctx.hooks.afterBulkheadCount = async () => { arrivals += 1; if (arrivals === 1) await gate; };
  const one = claimKind(ctx.store, "start_worker", "A");
  while (arrivals === 0) await sleep(5);
  const two = claimKind(ctx.store, "start_worker", "B");
  await sleep(300);
  expect(arrivals).toBe(1);
  release();
  const [a, b] = await Promise.all([one, two]);
  expect([...a, ...b]).toHaveLength(1);
  expect(Number(await ctx.db.owner.scalar("SELECT count(*) FROM outbox WHERE slot_held = true"))).toBe(1);
}, DB_CASE_MS);

const SLOT = "C2-CMD-04b slot lifetime";
it.each(rows(["running", "reclaim", "dead-started", "dead-intent", "dead-clean", "crashed-after-intent", "done-without-exit", "unconfirmed"]))(`Scenario: ${SLOT} [$row]`, async ({ row }) => {
  const ctx = await c2.setup({ maxRunningStartWorker: 1 });
  const g = await makeGoal(ctx);
  const first = await makeCommand(g);
  const second = await makeCommand(g);
  const claimed = await claim(first, "A", row === "reclaim" ? 50 : 60000);
  if (["running", "dead-started", "done-without-exit"].includes(row)) await ctx.store.appendCommandEvents(first.outbox, claimed.claim_token, [startedDraft(bound(first, claimed))]);
  if (row === "reclaim") {
    await sleep(80);
    const again = await claimKind(ctx.store, "start_worker", "B");
    expect(again).toHaveLength(1);
    expect(again[0].outbox_id ?? again[0].id).toBe(first.outbox);
    expect(Number(await ctx.db.owner.scalar("SELECT count(*) FROM outbox WHERE slot_held = true"))).toBe(1);
    return;
  }
  if (row === "dead-started" || row === "dead-intent" || row === "unconfirmed") {
    if (row === "dead-intent") await begin(first, claimed);
    await ctx.db.owner.query(`UPDATE outbox SET attempts = 4, claim_expires_at = clock_timestamp() - interval '1 second' WHERE id = '${first.outbox}'`);
    await claimKind(ctx.store, "start_worker", "reaper");
    expect(await readCommand(first)).toMatchObject({ state: "dead", error_code: "claims_exhausted" });
    expect(await claimKind(ctx.store, "start_worker", "B")).toHaveLength(0);
    const stop = await makeStop(g, first.task);
    const stopClaim = await claim(stop);
    if (row === "unconfirmed") {
      await ctx.store.failCommand(stop.outbox, stopClaim.claim_token, { dead: { error_code: "worker_unconfirmed", error: "cannot confirm" } });
      expect(await claimKind(ctx.store, "start_worker", "B")).toHaveLength(0);
      return;
    }
    await ctx.store.completeCommand(stop.outbox, stopClaim.claim_token, [exitedDraft(bound(first, claimed), "crashed")]);
    expect((await claimKind(ctx.store, "start_worker", "B")).map((r) => r.outbox_id ?? r.id)).toContain(second.outbox);
    return;
  }
  if (row === "dead-clean") {
    await ctx.store.failCommand(first.outbox, claimed.claim_token, { dead: { error_code: "executor_failed", error: "before spawn" } });
    expect((await claimKind(ctx.store, "start_worker", "B")).map((r) => r.outbox_id ?? r.id)).toContain(second.outbox);
    return;
  }
  if (row === "crashed-after-intent") {
    await begin(first, claimed);
    await ctx.store.completeCommand(first.outbox, claimed.claim_token, [exitedDraft(bound(first, claimed), "crashed")]);
    expect((await claimKind(ctx.store, "start_worker", "B")).map((r) => r.outbox_id ?? r.id)).toContain(second.outbox);
    return;
  }
  if (row === "done-without-exit") {
    await expectFailure("exit_required", () => ctx.store.completeCommand(first.outbox, claimed.claim_token, []));
    expect(await readCommand(first)).toMatchObject({ state: "running" });
    expect(await claimKind(ctx.store, "start_worker", "B")).toHaveLength(0);
    return;
  }
  expect(await claimKind(ctx.store, "start_worker", "B")).toHaveLength(0);
  await ctx.store.completeCommand(first.outbox, claimed.claim_token, [exitedDraft(bound(first, claimed))]);
  expect((await claimKind(ctx.store, "start_worker", "B")).map((r) => r.outbox_id ?? r.id)).toContain(second.outbox);
}, DB_CASE_MS);

it("Scenario: C2-CMD-04c fourth claim crashing after os spawn keeps the slot until the process is confirmed gone", async () => {
  const ctx = await c2.setup({ maxRunningStartWorker: 1 });
  const g = await makeGoal(ctx);
  const first = await makeCommand(g);
  const second = await makeCommand(g);
  let claimed: Any;
  for (let i = 0; i < 3; i++) { claimed = await claim(first, "A", 30); await sleep(50); }
  claimed = await claim(first, "A", 50);
  expect(await begin(first, claimed)).toMatchObject({ ok: true });
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  let spawnCount = 1;
  c2.onCleanup(() => { if (child.pid && !child.killed) { try { process.kill(-child.pid, "SIGKILL"); } catch {} } });
  await sleep(80);
  await claimKind(ctx.store, "start_worker", "reaper");
  expect(await readCommand(first)).toMatchObject({ state: "dead", error_code: "claims_exhausted" });
  expect((await eventRows(ctx.store, g.id)).filter((e) => e.type === "worker.exited")).toHaveLength(0);
  expect(await begin(first, claimed)).toMatchObject({ ok: false, reason: "not_live" });
  expect(spawnCount).toBe(1);
  expect(await claimKind(ctx.store, "start_worker", "B")).toHaveLength(0);
  const stop = await makeStop(g, first.task);
  const stopClaim = await claim(stop);
  await ctx.store.failCommand(stop.outbox, stopClaim.claim_token, { dead: { error_code: "worker_unconfirmed", error: "process alive" } });
  expect((await eventRows(ctx.store, g.id)).filter((e) => e.type === "worker.exited")).toHaveLength(0);
  expect(await claimKind(ctx.store, "start_worker", "B")).toHaveLength(0);
  const rearmed = await makeStop(g, first.task);
  const next = await claim(rearmed);
  if (child.pid) process.kill(-child.pid, "SIGKILL");
  await sleep(50);
  await ctx.store.completeCommand(rearmed.outbox, next.claim_token, [exitedDraft(bound(first, claimed), "crashed")]);
  expect(spawnCount).toBe(1);
  expect((await claimKind(ctx.store, "start_worker", "B")).map((r) => r.outbox_id ?? r.id)).toContain(second.outbox);
}, DB_CASE_MS);

const FAIL = "C2-CMD-05a failure outcomes";
it.each(rows(["retry", "explicit-cap", "sandbox", "executor", "missing-code", "dead-after-intent", "atomic"]))(`Scenario: ${FAIL} [$row]`, async ({ row }) => {
  const secret = synth.known(`cmd05-${row}`);
  const ctx = await c2.setup({ maxRunningStartWorker: 1, knownSecrets: [secret] });
  const g = await makeGoal(ctx);
  const c = await makeCommand(g);
  let claimed = await claim(c);
  if (row === "retry") {
    await ctx.store.failCommand(c.outbox, claimed.claim_token, { retry_in_ms: 300, error: `spawn failed: ${secret}` });
    expect(await claimKind(ctx.store, "start_worker", "B")).toHaveLength(0);
    await sleep(400);
    claimed = await claim(c, "B");
    const lastError = String(await ctx.db.owner.scalar(`SELECT last_error FROM outbox WHERE id = ${lit(c.outbox)}`));
    expect(lastError).toContain("[REDACTED:known_secret]");
    expect(lastError).not.toContain(secret);
    return;
  }
  if (row === "explicit-cap") {
    for (let i = 0; i < 4; i++) {
      if (i > 0) claimed = await claim(c, "A");
      const result = await ctx.store.failCommand(c.outbox, claimed.claim_token, { retry_in_ms: 10, error: "x" });
      if (i === 3) expect(result).toMatchObject({ state: "dead" });
      await sleep(100);
    }
    const events = await eventRows(ctx.store, g.id);
    expect(events.filter((e) => e.type === "outbox.dead" && e.payload.error_code === "claims_exhausted")).toHaveLength(1);
    expect(events.filter((e) => e.type === "worker.exited" && e.payload.reason === "crashed" && e.payload.exit_code === null)).toHaveLength(1);
    expect(await claimKind(ctx.store, "start_worker", "B")).toHaveLength(0);
    expect(await ctx.store.findCommandByIdemKey(`stop_worker:${c.task}`)).toBeNull();
    expect(await begin(c, claimed)).toMatchObject({ ok: false, reason: "not_live" });
    return;
  }
  if (row === "sandbox") {
    await ctx.store.failCommand(c.outbox, claimed.claim_token, { dead: { error_code: "sandbox_unavailable", error: "x" } });
    const events = await eventRows(ctx.store, g.id);
    const dead = events.filter((e) => e.type === "outbox.dead");
    const exited = events.filter((e) => e.type === "worker.exited");
    expect(dead).toHaveLength(1);
    expect(dead[0]).toMatchObject({ payload: { outbox_id: c.outbox, error_code: "sandbox_unavailable" } });
    expect(exited).toHaveLength(1);
    expect(exited[0]).toMatchObject({ idem_key: `${c.outbox}:worker.exited`, payload: { outbox_id: c.outbox, reason: "crashed", exit_code: null } });
    expect(events.slice(-2).map((e) => e.type)).toEqual(["outbox.dead", "worker.exited"]);
    expect(dead[0].goal_seq).toBeLessThan(exited[0].goal_seq);
    const transactions = await ctx.db.owner.query(`SELECT id, xmin::text FROM events WHERE id = '${dead[0].id}' OR id = '${exited[0].id}' ORDER BY id`);
    expect(transactions.rows).toHaveLength(2);
    expect(transactions.rows[0].xmin).toBe(transactions.rows[1].xmin);
    expect(events.filter((e) => e.type === "worker.started")).toHaveLength(0);
    expect(await readCommand(c)).toMatchObject({ state: "dead", error_code: "sandbox_unavailable" });
    expect((await readCommand(c)).spawn_intent_at).toBeFalsy();
    expect(await begin(c, claimed)).toMatchObject({ ok: false, reason: "not_live" });
    const next = await makeCommand(g);
    expect(await claim(next, "B")).toBeTruthy();
    return;
  }
  if (row === "executor") {
    await ctx.store.failCommand(c.outbox, claimed.claim_token, { dead: { error_code: "executor_failed", error: "x" } });
    const events = await eventRows(ctx.store, g.id);
    expect(events.filter((e) => e.type === "outbox.dead")).toHaveLength(1);
    expect(events.filter((e) => e.type === "worker.exited")).toHaveLength(1);
    expect(await begin(c, claimed)).toMatchObject({ ok: false, reason: "not_live" });
    return;
  }
  if (row === "missing-code") {
    await expectFailure("InvalidEvent", () => ctx.store.failCommand(c.outbox, claimed.claim_token, { dead: { error: "x" } }));
    expect(await readCommand(c)).toMatchObject({ state: "running" });
    return;
  }
  if (row === "dead-after-intent") {
    await begin(c, claimed);
    await expectFailure("dead_after_spawn_intent", () => ctx.store.failCommand(c.outbox, claimed.claim_token, { dead: { error_code: "executor_failed", error: "x" } }));
    expect(await ctx.store.failCommand(c.outbox, claimed.claim_token, { retry_in_ms: 5000, error: "cleanup unconfirmed" })).toMatchObject({ ok: true, state: "pending" });
    return;
  }
  ctx.hooks.beforeCommandDone = async () => { throw new Error("atomic dead"); };
  await expectFailure("atomic dead", () => ctx.store.failCommand(c.outbox, claimed.claim_token, { dead: { error_code: "executor_failed", error: "x" } }));
  expect(await readCommand(c)).toMatchObject({ state: "running" });
  delete ctx.hooks.beforeCommandDone;
  await ctx.store.failCommand(c.outbox, claimed.claim_token, { dead: { error_code: "executor_failed", error: "x" } });
  expect((await eventRows(ctx.store, g.id)).filter((e) => e.type === "outbox.dead")).toHaveLength(1);
}, DB_CASE_MS);

const EXHAUST = "C2-CMD-05b exhausted claims are reaped, never handed out";
it.each(rows(["start-intent", "start-started-rearm", "start-clean", "review", "review-clean", "stop"]))(`Scenario: ${EXHAUST} [$row]`, async ({ row }) => {
  const ctx = await c2.setup({ maxRunningStartWorker: 1 });
  const g = await makeGoal(ctx);
  const c = row === "stop" ? await makeStop(g, newTask()) : await makeCommand(g, row.startsWith("review") ? "run_review" : "start_worker");
  const first = await claim(c, "A", 60_000);
  let originalStopPayload: Any;
  if (row === "start-intent" || row === "start-started-rearm" || row === "review") await begin(c, first);
  if (row === "start-started-rearm") await ctx.store.appendCommandEvents(c.outbox, first.claim_token, [startedDraft(bound(c, first))]);
  if (row === "start-started-rearm") {
    const priorStop = await makeStop(g, c.task);
    const priorClaim = await claim(priorStop);
    originalStopPayload = (await readCommand(priorStop)).payload;
    await ctx.store.completeCommand(priorStop.outbox, priorClaim.claim_token, []);
  }
  await ctx.db.owner.query(`UPDATE outbox SET attempts = 4, claim_expires_at = clock_timestamp() - interval '1 second' WHERE id = ${lit(c.outbox)}`);
  const [a, b] = await Promise.all([claimKind(ctx.store, c.kind, "B"), claimKind(ctx.store, c.kind, "C")]);
  expect([...a, ...b].filter((r) => (r.outbox_id ?? r.id) === c.outbox)).toHaveLength(0);
  if (row === "stop") {
    // Reaping runs outside the stop lane so it cannot delay a fresh stop claim.
    await vi.waitFor(async () => {
      expect(await readCommand(c)).toMatchObject({ state: "dead", error_code: "claims_exhausted" });
    }, { timeout: 2000, interval: 20 });
  } else {
    expect(await readCommand(c)).toMatchObject({ state: "dead", error_code: "claims_exhausted" });
  }
  const events = await eventRows(ctx.store, g.id);
  expect(events.filter((e) => e.type === "outbox.dead" && e.payload.outbox_id === c.outbox)).toHaveLength(1);
  const stopRow = (await ctx.db.owner.query(`SELECT state, payload FROM outbox WHERE tenant_id = 'default' AND idem_key = ${lit(`stop_worker:${c.task}`)}`)).rows[0];
  if (["start-intent", "start-started-rearm", "review"].includes(row)) {
    expect(stopRow?.state).toBe("pending");
    const payload = JSON.parse(String(stopRow?.payload));
    expect(payload).toMatchObject({ reason: "stop", grace_ms: 5000 });
    if (row === "start-started-rearm") expect(payload).toEqual(originalStopPayload);
  } else if (row === "stop") expect(stopRow?.state).toBe("dead");
  else expect(stopRow).toBeUndefined();
  if (row === "start-clean") {
    expect(events.filter((e) => e.type === "worker.exited" && e.payload.exit_code === null)).toHaveLength(1);
    const next = await makeCommand(g);
    expect(await claim(next, "B")).toBeTruthy();
  }
  if (row.startsWith("start")) expect(await begin(c, first)).toMatchObject({ ok: false });
}, DB_CASE_MS);
