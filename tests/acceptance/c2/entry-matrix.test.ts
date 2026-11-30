import { expect, it } from "vitest";
import { DB_CASE_MS, useC2, type Any } from "../../helpers/c2/store.js";
import { draft, evidenceDraft, exitedDraft, interruptedReviewDraft, l0Draft, newTask, outputDraft, progressDraft, receivedDraft, reviewStartedDraft, startedDraft } from "../../helpers/c2/builders.js";
import { append, begin, bound, claim, eventCount, eventRows, expectFailure, inTx, makeCommand, makeGoal, makeStop, outboxId, readCommand, tableCount, type CommandFixture, type GoalFixture } from "../../helpers/c2/workflow.js";

const c2 = useC2();
const rows = (names: string[]) => names.map((row) => ({ row }));
const NAME = "C2-PORT-05a forged or mismatched writes are rejected and change nothing";

async function exhaust(c: CommandFixture, claimed: Any, intent: boolean, started = false) {
  if (intent || started) expect(await begin(c, claimed)).toMatchObject({ ok: true });
  if (started) await c.goal.store.appendCommandEvents(c.outbox, claimed.claim_token, [startedDraft(bound(c, claimed))]);
  await c.goal.ctx.db.owner.query(`UPDATE outbox SET attempts = 4, claim_expires_at = clock_timestamp() - interval '1 second' WHERE id = '${c.outbox}'`);
  await c.goal.store.claimCommands({ holder: "reaper", kinds: [c.kind], limit: 10, lease_ms: 1000 });
  expect(await readCommand(c)).toMatchObject({ state: "dead", error_code: "claims_exhausted" });
}

async function workerAndClaim(g: GoalFixture) {
  const c = await makeCommand(g);
  const claimed = await claim(c);
  return { c, claimed, b: bound(c, claimed) };
}

it.each(rows([
  "output-ok", "progress-ok", "executor-policy", "second-received", "scheduler-forges", "stop-writes-exit", "stop-exception",
  "stop-exception-append", "review-writes-exit", "progress-wrong-kind", "other-outbox", "other-task", "evidence-without-exit",
  "evidence-after-timeout", "progress-key", "progress-other-outbox", "progress-bad-key", "l0-batch", "l0-other-task",
  "l0-wrong-level", "l0-rollback", "l0-append", "review-stop-exception", "review-stop-early",
]))(`Scenario: ${NAME} [$row]`, async ({ row }) => {
  const ctx = await c2.setup();
  const g = await makeGoal(ctx);

  if (row === "stop-exception" || row === "stop-exception-append") {
    for (const hasStarted of [false, true]) {
      const { c, claimed, b } = await workerAndClaim(g);
      await exhaust(c, claimed, true, hasStarted);
      const stop = await makeStop(g, c.task);
      const stopClaim = await claim(stop);
      const wrong = exitedDraft(b, "crashed", { outbox_id: stop.outbox });
      wrong.idem_key = `${c.outbox}:worker.exited`;
      await expectFailure("InvalidEvent", () => ctx.store.completeCommand(stop.outbox, stopClaim.claim_token, [wrong]));
      const correct = exitedDraft(b, "crashed", { outbox_id: c.outbox });
      if (row === "stop-exception-append") {
        await expectFailure("EntryNotAllowed", () => ctx.store.appendCommandEvents(stop.outbox, stopClaim.claim_token, [correct]));
      } else {
        expect((await ctx.store.completeCommand(stop.outbox, stopClaim.claim_token, [correct])).ok).toBe(true);
        const stored = (await eventRows(ctx.store, g.id)).find((e) => e.type === "worker.exited" && e.payload.task_id === c.task);
        expect(stored.payload.outbox_id).toBe(c.outbox);
        const next = await makeCommand(g);
        expect(await claim(next, "host-b")).toBeTruthy();
      }
    }
    return;
  }

  if (row === "review-stop-exception" || row === "review-stop-early") {
    const worker = await makeCommand(g);
    const review = await makeCommand(g, "run_review", newTask(), [worker.task]);
    const reviewClaim = await claim(review);
    if (row === "review-stop-exception") await exhaust(review, reviewClaim, true);
    const stop = await makeStop(g, review.task);
    const stopClaim = await claim(stop);
    const b = { ...bound(review, reviewClaim), targets: [worker.task] };
    if (row === "review-stop-early") {
      await begin(review, reviewClaim);
      await ctx.store.appendCommandEvents(review.outbox, reviewClaim.claim_token, [reviewStartedDraft(b)]);
      await expectFailure("EntryNotAllowed", () => ctx.store.completeCommand(stop.outbox, stopClaim.claim_token, [interruptedReviewDraft({ ...b, outbox: review.outbox })]));
      return;
    }
    for (const wrongId of [stop.outbox, worker.outbox]) {
      const wrong = interruptedReviewDraft({ ...b, outbox: wrongId });
      wrong.idem_key = `${review.outbox}:review.result`;
      wrong.payload.outbox_id = wrongId;
      await expectFailure("InvalidEvent", () => ctx.store.completeCommand(stop.outbox, stopClaim.claim_token, [wrong]));
    }
    const correct = interruptedReviewDraft({ ...b, outbox: review.outbox });
    expect((await ctx.store.completeCommand(stop.outbox, stopClaim.claim_token, [correct])).ok).toBe(true);
    const stored = (await eventRows(ctx.store, g.id)).find((e) => e.type === "review.rejected");
    expect(stored).toMatchObject({ idem_key: `${review.outbox}:review.result`, payload: { outbox_id: review.outbox } });
    return;
  }

  const { c, claimed, b } = await workerAndClaim(g);
  if (row === "output-ok") {
    const result = await ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [outputDraft(b)]);
    expect(result[0].type).toBe("worker.output");
    expect(result[0].payload.outbox_id).toBeUndefined();
  } else if (row === "progress-ok") {
    await ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [progressDraft(b, 1)]);
  } else if (row === "executor-policy") {
    await begin(c, claimed);
    await ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [startedDraft(b)]);
    await expectFailure("EntryNotAllowed", () => ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [draft("policy.allowed", { task: c.task, cause: g.cause })]));
  } else if (row === "second-received") {
    await expectFailure("EntryNotAllowed", () => append(g, [receivedDraft()]));
    await begin(c, claimed);
    await ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [startedDraft(b)]);
    await expectFailure("EntryNotAllowed", () => ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [receivedDraft()]));
  } else if (row === "scheduler-forges") {
    await expectFailure("EntryNotAllowed", () => append(g, [exitedDraft(b)]));
  } else if (row === "stop-writes-exit") {
    const stop = await makeStop(g, c.task);
    const stopClaim = await claim(stop);
    await expectFailure("EntryNotAllowed", () => ctx.store.completeCommand(stop.outbox, stopClaim.claim_token, [exitedDraft(b)]));
  } else if (row === "review-writes-exit" || row === "progress-wrong-kind") {
    const review = await makeCommand(g, "run_review", newTask(), [c.task]);
    const rc = await claim(review);
    const reviewBound = { ...bound(review, rc), targets: [c.task] };
    await begin(review, rc);
    await ctx.store.appendCommandEvents(review.outbox, rc.claim_token, [reviewStartedDraft(reviewBound)]);
    const d = row === "review-writes-exit" ? exitedDraft(reviewBound) : progressDraft(reviewBound, 1);
    await expectFailure("EntryNotAllowed", () => ctx.store.appendCommandEvents(review.outbox, rc.claim_token, [d]));
  } else if (row === "other-outbox") {
    const other = await makeCommand(g);
    await expectFailure("StaleClaim", () => ctx.store.completeCommand(c.outbox, claimed.claim_token, [exitedDraft({ ...b, outbox: other.outbox })]));
  } else if (row === "other-task") {
    await expectFailure("StaleClaim", () => ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [outputDraft({ ...b, task: newTask() })]));
  } else if (row === "evidence-without-exit" || row === "evidence-after-timeout") {
    await begin(c, claimed);
    await ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [startedDraft(b)]);
    const before = await eventCount(ctx.store, g.id);
    const batch = row === "evidence-after-timeout" ? [exitedDraft(b, "timeout"), evidenceDraft(b)] : [evidenceDraft(b)];
    const rejection = await expectFailure("InvalidEvent", () => ctx.store.completeCommand(c.outbox, claimed.claim_token, batch));
    expect(rejection.error).toMatchObject({ name: "InvalidEvent", errors: [{ path: "/reason", code: "invalid" }] });
    expect(await eventCount(ctx.store, g.id)).toBe(before);
    expect(await readCommand(c)).toMatchObject({ state: "running" });
  } else if (row === "progress-key") {
    const original = progressDraft(b, 2, "a".repeat(40), 1);
    const [first] = await ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [original]);
    const same = progressDraft(b, 2, "a".repeat(40), 99);
    const [duplicate] = await ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [same]);
    expect(duplicate).toMatchObject({ duplicate: true, goal_seq: first.goal_seq, payload: first.payload });
    await expectFailure("IdempotencyConflict", () => ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [progressDraft(b, 2, "b".repeat(40), 1)]));
    await ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [progressDraft(b, 3, "c".repeat(40), 1)]);
    const before = await eventCount(ctx.store, g.id);
    await expectFailure("EntryNotAllowed", () => ctx.store.completeCommand(c.outbox, claimed.claim_token, [progressDraft(b, 4, "a".repeat(40), 1), exitedDraft(b)]));
    expect(await eventCount(ctx.store, g.id)).toBe(before);
    expect(await readCommand(c)).toMatchObject({ state: "running" });
    expect(await ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [progressDraft(b, 4, "a".repeat(40), 1)])).toMatchObject([{ type: "worker.progress" }]);
    expect(await ctx.store.completeCommand(c.outbox, claimed.claim_token, [exitedDraft(b)])).toMatchObject({ ok: true });
  } else if (row === "progress-other-outbox") {
    const other = await makeCommand(g);
    await expectFailure("StaleClaim", () => ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [progressDraft({ ...b, outbox: other.outbox }, 1)]));
  } else if (row === "progress-bad-key") {
    await expectFailure("InvalidEvent", () => ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [progressDraft(b, 2, undefined, 1, `worker.progress:${c.outbox}:3`)]));
  } else if (row.startsWith("l0-")) {
    if (row === "l0-append") {
      await expectFailure("EntryNotAllowed", () => ctx.store.appendCommandEvents(c.outbox, claimed.claim_token, [l0Draft(b)]));
      return;
    }
    if (row === "l0-rollback") ctx.hooks.beforeCommandDone = async () => { throw new Error("injected before done"); };
    const cross = l0Draft(b);
    cross.task_id = newTask();
    cross.payload.task_id = cross.task_id;
    const batch = row === "l0-other-task" ? [cross, exitedDraft(b, "crashed")] : [l0Draft(b), exitedDraft(b, "crashed")];
    if (row === "l0-wrong-level") {
      const second = l0Draft(b, { detector: "resource_cpu" });
      second.idem_key += ":second";
      const variants = [
        [l0Draft(b, { level: "stop" }), exitedDraft(b, "crashed")],
        [l0Draft(b, { detector: "no_progress" }), exitedDraft(b, "crashed")],
        [l0Draft(b), second, exitedDraft(b, "crashed")],
        [l0Draft(b)],
      ];
      for (const variant of variants) await expectFailure("InvalidEvent", () => ctx.store.completeCommand(c.outbox, claimed.claim_token, variant));
      expect(await readCommand(c)).toMatchObject({ state: "running" });
      return;
    }
    if (row === "l0-batch") {
      expect((await ctx.store.completeCommand(c.outbox, claimed.claim_token, batch)).ok).toBe(true);
      const events = await eventRows(ctx.store, g.id);
      expect(events.slice(-2).map((e) => e.type)).toEqual(["guard.escalated", "worker.exited"]);
      const next = await makeCommand(g);
      expect(await claim(next, "host-b")).toBeTruthy();
    } else {
      const before = await eventCount(ctx.store, g.id);
      await expectFailure(row === "l0-rollback" ? "injected before done" : "InvalidEvent", () => ctx.store.completeCommand(c.outbox, claimed.claim_token, batch));
      expect(await eventCount(ctx.store, g.id)).toBe(before);
      expect(await readCommand(c)).toMatchObject({ state: "running" });
    }
  }
}, 120000);
