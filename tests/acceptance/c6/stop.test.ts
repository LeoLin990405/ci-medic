// C6-TR-04, C6-TR-08 and C6-STOP-01 — frozen kill/stop scenarios.
import { expect, it } from "vitest";
import { ID } from "../../helpers/builders.js";
import {
  allEvents,
  eventsOfType,
  lifecycle,
  oneEvent,
  runStart,
  runStop,
} from "../../helpers/c6/exec.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

function percentile95(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.95) - 1];
}

async function killDurations(ctx: Any): Promise<number[]> {
  const kill = allEvents(ctx).find((event) => event.type === "operator.kill");
  const rows = await lifecycle(ID.goal, ID.task);
  const gone = rows.filter((row) => row.kind === "exit" && row.source === "supervisor").at(-1);
  expect(gone).toBeDefined();
  return [Date.parse(gone.wall_ts) - Date.parse(kill.ts ?? kill.wall_ts ?? ctx.captured.killTs)];
}

it("Scenario: C6-TR-04a PRD-S9b kill right after the release stops the worker in time", async () => {
  const durations: number[] = [];
  for (let run = 0; run < 20; run += 1) {
    const { ctx } = await runStart({ mode: "hang_ignore_term", pause: "worker.after_started", killAfterStartedMs: 300, run, postgres: true });
    durations.push(...await killDurations(ctx));
    expect(eventsOfType(ctx, "worker.started")).toHaveLength(1);
    expect(eventsOfType(ctx, "worker.exited").filter((event) => event.reason === "killed")).toHaveLength(1);
  }
  console.info(`C6-TR-04a kill durations ms: ${durations.join(",")}`);
  expect(Math.max(...durations)).toBeLessThanOrEqual(3500);
  expect(percentile95(durations)).toBeLessThanOrEqual(3000);
}, 240_000);

it("Scenario: C6-TR-04b timeout stop upgraded by a later kill", async () => {
  const { ctx } = await runStart({ mode: "hang_ignore_term", stop: { reason: "timeout", grace_ms: 5000 }, killAfterGraceMs: 1000, postgres: true });
  const [duration] = await killDurations(ctx);
  expect(duration).toBeLessThanOrEqual(3000);
  expect(oneEvent(ctx, "worker.exited").reason).toBe("killed");
}, 30_000);

const TR08A = "C6-TR-08a stop_worker cases";
const TR08A_ROWS = [
  { row: "a", result: "done" },
  { row: "b", result: "killed" },
  { row: "c", result: "stopped" },
  { row: "d", result: "crashed" },
  { row: "e", result: "crashed" },
  { row: "f", result: "worker_unconfirmed" },
  { row: "g", result: "crashed" },
  { row: "h", result: "checks_failed" },
  { row: "i", result: "worker_unconfirmed" },
  { row: "j", result: "cancelled" },
  { row: "k", result: "killed" },
  { row: "l", result: "worker_unconfirmed" },
  { row: "m", result: "killed" },
];
for (const variant of TR08A_ROWS) {
  it(`Scenario: ${TR08A} [${variant.row}]`, async () => {
    const { ctx, result } = await runStop({ stopCase: variant.row, mode: "hang_ignore_term", retryAfterCleanup: variant.row === "m", postgres: true });
    const exits = eventsOfType(ctx, "worker.exited");
    const reviews = eventsOfType(ctx, "review.rejected");
    if (variant.row === "a") {
      expect(allEventCount(ctx)).toBe(0);
      expect(JSON.stringify(result)).toContain("done");
    }
    if (["d", "e", "g"].includes(variant.row)) {
      expect(exits).toHaveLength(1);
      expect(exits[0]).toMatchObject({ reason: "crashed", outbox_id: ID.outbox });
    }
    if (["j", "k", "m"].includes(variant.row)) {
      expect(exits).toHaveLength(1);
      expect(exits[0].reason).toBe(variant.row === "j" ? "cancelled" : "killed");
    }
    if (variant.row === "h") {
      expect(reviews).toHaveLength(1);
      expect(reviews[0]).toMatchObject({ outcome: "checks_failed", outbox_id: ID.reviewOutbox });
      expect(reviews[0].checks).toHaveLength(7);
      expect(reviews[0].checks.find((item: Any) => item.id === "fresh_clone_tests").detail).toBe("interrupted; not rerun");
      const raw = allEvents(ctx).find((event) => event.type === "review.rejected");
      expect(raw.idem_key).toBe(`${ID.reviewOutbox}:review.result`);
    }
    if (["f", "i", "l"].includes(variant.row)) {
      expect(exits).toHaveLength(0);
      expect(reviews).toHaveLength(0);
      expect(JSON.stringify(result)).toContain("worker_unconfirmed");
    }
    if (variant.row === "b") expect(exits.some((event) => event.reason === "killed")).toBe(true);
  }, 60_000);
}

function allEventCount(ctx: Any): number {
  return ctx.captured.events.length + ctx.captured.results.flatMap((value: Any) => value?.events ?? []).length;
}

it("Scenario: C6-STOP-01a PRD-S9 kill timing for a SIGTERM-ignoring worker", async () => {
  const durations: number[] = [];
  for (let run = 0; run < 20; run += 1) {
    const { ctx } = await runStart({ mode: "hang_ignore_term", killAfterStartedMs: 0, run, postgres: true });
    durations.push(...await killDurations(ctx));
  }
  console.info(`C6-STOP-01a kill durations ms: ${durations.join(",")}`);
  expect(durations).toHaveLength(20);
  expect(Math.max(...durations)).toBeLessThanOrEqual(3500);
  expect(percentile95(durations)).toBeLessThanOrEqual(3000);
}, 240_000);

it("Scenario: C6-STOP-01b unrelated process never signalled", async () => {
  const { ctx, sentinel } = await runStop({ mode: "hang_ignore_term", sentinel: true, stopCase: "unrelated-pid-hint", postgres: true });
  expect(sentinel.exitCode).toBeNull();
  expect(sentinel.signalCode).toBeNull();
  expect(oneEvent(ctx, "worker.exited").reason).toBe("killed");
}, 30_000);

it("Scenario: C6-STOP-01c timeout grace shortened by kill", async () => {
  const { ctx } = await runStart({ mode: "hang_ignore_term", stop: { reason: "timeout", grace_ms: 5000 }, killAfterGraceMs: 1000, postgres: true });
  const kill = allEvents(ctx).find((event) => event.type === "operator.kill");
  const rows = await lifecycle(ID.goal, ID.task);
  const sigkill = rows.find((row) => row.kind === "signal" && row.signal === "SIGKILL");
  const gone = rows.filter((row) => row.kind === "exit" && row.source === "supervisor").at(-1);
  const killTs = Date.parse(kill.ts ?? kill.wall_ts ?? ctx.captured.killTs);
  expect(Date.parse(sigkill.wall_ts) - killTs).toBeLessThanOrEqual(2000);
  expect(Date.parse(gone.wall_ts) - killTs).toBeLessThanOrEqual(2500);
}, 30_000);
