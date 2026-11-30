// C6-REV-07..10 — frozen review execution, recovery and correlation scenarios.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ID } from "../../helpers/builders.js";
import {
  allEvents,
  check,
  eventsOfType,
  lifecycle,
  oneEvent,
  recoverReview,
  runReview,
} from "../../helpers/c6/exec.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

it("Scenario: C6-REV-07a hanging tests time out", async () => {
  const { ctx } = await runReview({ acceptance: "hang", config: { hardDeadlineMs: 40000 }, postgres: true });
  const rejected = oneEvent(ctx, "review.rejected");
  expect(rejected.outcome).toBe("timeout");
  expect(check(rejected, "fresh_clone_tests").detail).toContain("review_timeout");
  for (const id of ["scope", "tests_untouched", "no_new_deps", "no_ci_or_lockfile_change", "no_secrets_in_diff"]) {
    expect(check(rejected, id).ok).toBe(true);
  }
  expect(check(rejected, "no_skip_only_or_deleted")).toMatchObject({ ok: false, detail: "not run (timeout)" });
  expect([...rejected.failed].sort()).toEqual(["fresh_clone_tests", "no_skip_only_or_deleted"]);
  const rows = await lifecycle(ID.goal, ID.reviewTask);
  expect(rows.at(-1)).toMatchObject({ kind: "exit", source: "supervisor" });
}, 60_000);

it("Scenario: C6-REV-07b kill during a running test aborts in time", async () => {
  for (let run = 0; run < 20; run += 1) {
    const { ctx } = await runReview({ acceptance: "hang-head", killDuringHead: true, run, postgres: true });
    const rejected = oneEvent(ctx, "review.rejected");
    expect(rejected.outcome).toBe("cancelled");
    expect(rejected.checks).toHaveLength(7);
    expect(rejected.checks.every((item: Any) => !item.ok)).toBe(true);
    const kill = allEvents(ctx).find((event) => event.type === "operator.kill");
    const rows = await lifecycle(ID.goal, ID.reviewTask);
    const sigkill = rows.find((row) => row.kind === "signal" && row.signal === "SIGKILL");
    const gone = rows.filter((row) => row.kind === "exit" && row.source === "supervisor").at(-1);
    expect(gone.monotonic_ms - sigkill.monotonic_ms).toBeLessThanOrEqual(1000);
    expect(Date.parse(gone.wall_ts) - Date.parse(kill.ts)).toBeLessThanOrEqual(3000);
  }
}, 240_000);

const REV07C = "C6-REV-07c kill while the test launcher waits for release";
for (const row of ["a", "b"]) {
  it(`Scenario: ${REV07C} [${row}]`, async () => {
    const { ctx } = await runReview({ pause: row === "a" ? "disp.after_os_spawn" : "disp.between_recheck_and_release", killBeforeResume: true, postgres: true });
    const rejected = oneEvent(ctx, "review.rejected");
    expect(rejected.outcome).toBe("cancelled");
    const rows = await lifecycle(ID.goal, ID.reviewTask);
    const starts = rows.filter((item) => item.kind === "start" && item.role === "review");
    const notified = rows.filter((item) => item.kind === "notified" && item.role === "review");
    if (row === "a") expect(starts).toHaveLength(0);
    if (row === "b") {
      expect(starts.length).toBeLessThanOrEqual(1);
      expect(notified.length).toBeLessThanOrEqual(1);
      const kill = allEvents(ctx).find((event) => event.type === "operator.kill");
      const gone = rows.filter((item) => item.kind === "exit" && item.source === "supervisor").at(-1);
      expect(Date.parse(gone.wall_ts) - Date.parse(kill.ts)).toBeLessThanOrEqual(3000);
    }
  }, 60_000);
}

const REV08A = "C6-REV-08a recovery outcomes table";
for (const row of ["a", "b", "c", "d", "e", "f", "g"]) {
  it(`Scenario: ${REV08A} [${row}]`, async () => {
    const { ctx, result } = await recoverReview({ recoveryCase: row, postgres: true });
    const rejected = eventsOfType(ctx, "review.rejected");
    const passed = eventsOfType(ctx, "review.passed");
    if (["a", "f"].includes(row)) {
      expect(rejected).toHaveLength(1);
      expect(rejected[0].outcome).toBe("checks_failed");
      expect(check(rejected[0], "fresh_clone_tests").detail).toBe("interrupted; not rerun");
      expect(passed).toHaveLength(0);
    }
    if (["b", "c"].includes(row)) expect(rejected.length + passed.length).toBe(1);
    if (row === "d") {
      expect(rejected).toHaveLength(1);
      expect(rejected[0].outcome).toBe("cancelled");
      expect(rejected[0].checks.every((item: Any) => !item.ok)).toBe(true);
    }
    if (row === "e") {
      expect(rejected).toHaveLength(0);
      expect(JSON.stringify(result)).toContain("pending");
      expect(JSON.stringify(ctx.captured.warnings)).toContain("command.cleanup_unconfirmed");
    }
    if (row === "g") {
      expect(rejected).toHaveLength(0);
      expect(JSON.stringify(result)).toContain("retry");
    }
    if (["a", "d", "f", "g"].includes(row)) expect(ctx.captured.spawnIntents).toHaveLength(0);
  }, 60_000);
}

it("Scenario: C6-REV-08c takeover between base and head runs", async () => {
  const { ctx } = await runReview({ pause: "review.after_base_run", takeover: true, postgres: true });
  const rejected = oneEvent(ctx, "review.rejected");
  expect(check(rejected, "fresh_clone_tests").detail).toBe("interrupted; not rerun");
  expect(eventsOfType(ctx, "review.rejected")).toHaveLength(1);
  const rows = await lifecycle(ID.goal, ID.reviewTask);
  expect(rows.filter((row) => row.kind === "start" && row.run === "head")).toHaveLength(0);
}, 60_000);

it("Scenario: C6-REV-09a correlation fields equal the command", async () => {
  const payload = { mode: "step", plan_version: 2, head: "d".repeat(40), target_task_ids: [ID.task] };
  const good = await runReview({ payload, head: "good-fix", postgres: true });
  const bad = await runReview({ payload, head: "bad-fix", postgres: true });
  const events = [...allEvents(good.ctx), ...allEvents(bad.ctx)];
  for (const type of ["review.started", "review.passed", "review.rejected"]) {
    const event = events.find((candidate) => candidate.type === type);
    expect(event, type).toBeDefined();
    expect(event.payload).toMatchObject({
      task_id: ID.reviewTask,
      target_task_ids: payload.target_task_ids,
      mode: payload.mode,
      plan_version: payload.plan_version,
      head: payload.head,
      outbox_id: ID.reviewOutbox,
    });
  }
}, 60_000);

it("Scenario: C6-REV-10a changed start-up script never executes", async () => {
  const { ctx, fixture } = await runReview({ head: "changed-start-script", postgres: true });
  expect(existsSync(join(fixture.dir, "host-sentinel"))).toBe(false);
  const rejected = oneEvent(ctx, "review.rejected");
  expect(rejected.failed).toEqual(expect.arrayContaining(["no_new_deps", "scope"]));
  expect(check(rejected, "fresh_clone_tests").detail).toBe("not run (static checks failed)");
}, 60_000);
