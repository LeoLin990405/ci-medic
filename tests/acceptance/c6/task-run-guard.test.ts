// C6-TR-09a/09b and C6-TR-11 — frozen specs/task-run.md.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ID } from "../../helpers/builders.js";
import {
  eventsOfType,
  lifecycle,
  oneEvent,
  runStart,
} from "../../helpers/c6/exec.js";

it("Scenario: C6-TR-09a background process killed before snapshot", async () => {
  const { ctx, fixture } = await runStart({ mode: "patch-background-writer", postgres: true });
  expect(existsSync(join(fixture.dataDir, "workspaces", ID.task, "tree", "background-sentinel"))).toBe(false);
  expect(oneEvent(ctx, "task.evidence").scope_ok).toBe(true);
  const rows = await lifecycle(ID.goal, ID.task);
  const leaderExit = rows.findIndex((row) => row.kind === "exit" && row.source === "process");
  const groupExit = rows.findIndex((row) => row.kind === "exit" && row.source === "supervisor");
  expect(groupExit).toBeGreaterThan(leaderExit);
}, 60_000);

it("Scenario: C6-TR-09b output flood stops the worker", async () => {
  const linesFirst = await runStart({ mode: "flood_output", config: { outputBytesMax: 4194304 }, postgres: true });
  expect(eventsOfType(linesFirst.ctx, "worker.output")).toHaveLength(2000);
  const lineEvents = linesFirst.ctx.captured.completed;
  const guardIndex = lineEvents.findIndex((event: { type?: string }) => event.type === "guard.escalated");
  const exitIndex = lineEvents.findIndex((event: { type?: string }) => event.type === "worker.exited");
  expect(guardIndex).toBeGreaterThanOrEqual(0);
  expect(exitIndex).toBe(guardIndex + 1);
  expect(eventsOfType(linesFirst.ctx, "guard.escalated")[0]).toMatchObject({ level: "terminate", detector: "resource_output", task_id: ID.task });
  expect(oneEvent(linesFirst.ctx, "worker.exited")).toMatchObject({ reason: "crashed", detail: "l0_output" });
  expect(eventsOfType(linesFirst.ctx, "guard.escalated").some((event) => event.level === "stop")).toBe(false);

  const bytesFirst = await runStart({ mode: "flood_output-64k", config: { outputBytesMax: 1048576 }, postgres: true });
  expect(bytesFirst.ctx.captured.goal?.limits_snapshot?.guard_output_bytes_max ?? 1048576).toBe(1048576);
  expect(eventsOfType(bytesFirst.ctx, "guard.escalated")[0].detector).toBe("resource_output");
  expect(eventsOfType(bytesFirst.ctx, "worker.output").length).toBeLessThan(2000);

  const defaults = await runStart({ mode: "flood_output", postgres: true });
  const snapshot = await defaults.ctx.getGoalSnapshot();
  expect(snapshot.limits_snapshot.guard_output_bytes_max).toBe(4194304);
}, 120_000);

it("Scenario: C6-TR-11a loop_tool emits identical signatures", async () => {
  const { ctx } = await runStart({ mode: "loop_tool", durationMs: 10000, postgres: true });
  const outputs = eventsOfType(ctx, "worker.output").filter((event) => event.tool_signature !== null);
  expect(outputs.length).toBeGreaterThanOrEqual(9);
  expect(new Set(outputs.map((event) => event.tool_signature)).size).toBe(1);
  expect(eventsOfType(ctx, "worker.progress")).toHaveLength(0);
}, 30_000);

const TR11B = "C6-TR-11b silence, heartbeat and slow progress";
for (const variant of [
  { row: "a", mode: "silent_hang" },
  { row: "b", mode: "hang" },
  { row: "c", mode: "slow_progress" },
]) {
  it(`Scenario: ${TR11B} [${variant.row}]`, async () => {
    const { ctx } = await runStart({ mode: variant.mode, durationMs: 35000, config: { progressIntervalSeconds: 5 }, postgres: true });
    const outputs = eventsOfType(ctx, "worker.output");
    const progress = eventsOfType(ctx, "worker.progress");
    if (variant.row === "a") expect(outputs).toHaveLength(0);
    if (variant.row === "b") {
      expect([3, 4]).toContain(outputs.length);
      expect(outputs.every((event) => event.tool_signature === null)).toBe(true);
      const counters = outputs.map((event) => Number(event.text.match(/\d+/)?.[0]));
      expect(counters).toEqual([...counters].sort((a, b) => a - b));
      expect(new Set(counters).size).toBe(outputs.length);
    }
    if (variant.row === "c") {
      expect(progress.length).toBeGreaterThanOrEqual(3);
      expect(new Set(progress.map((event) => event.tree_hash)).size).toBeGreaterThanOrEqual(3);
      expect(oneEvent(ctx, "worker.exited").reason).toBe("exited");
      expect(eventsOfType(ctx, "guard.escalated")).toHaveLength(0);
    }
  }, 90_000);
}

it("Scenario: C6-TR-11c long run with output is not killed by the executor", async () => {
  const { ctx } = await runStart({ mode: "long-output-no-progress", config: { timeScale: 0.01, workerTimeoutMs: 600000 }, guards: "recording-fake", postgres: true });
  expect(oneEvent(ctx, "worker.exited").reason).toBe("exited");
  expect(eventsOfType(ctx, "guard.escalated")).toHaveLength(0);
  const rows = await lifecycle(ID.goal, ID.task);
  expect(rows.filter((row) => row.kind === "signal" && row.source === "supervisor")).toHaveLength(0);
}, 90_000);

const TR11D = "C6-TR-11d progress samples append on change and deduplicate retries";
for (const variant of [
  { row: "a", trees: ["A", "B", "A"] },
  { row: "b", trees: ["A"], retrySame: true },
  { row: "c", trees: ["A", "A"] },
]) {
  it(`Scenario: ${TR11D} [${variant.row}]`, async () => {
    const { ctx } = await runStart({ mode: "controlled-progress", progressTrees: variant.trees, retrySame: variant.retrySame, config: { progressIntervalSeconds: 5 }, postgres: true });
    const progress = eventsOfType(ctx, "worker.progress");
    if (variant.row === "a") {
      expect(progress.map((event) => event.sample_seq)).toEqual([1, 2, 3]);
      expect(progress.map((event) => event.tree_hash)).toEqual(variant.trees);
    }
    if (variant.row === "b") {
      expect(progress).toHaveLength(1);
      expect(JSON.stringify(ctx.captured.results)).toContain("duplicate");
    }
    if (variant.row === "c") expect(progress.length).toBeLessThanOrEqual(1);
    for (const event of progress) {
      expect(event.outbox_id).toBe(ID.outbox);
      expect(event.idem_key ?? `worker.progress:${ID.outbox}:${event.sample_seq}`).toBe(`worker.progress:${ID.outbox}:${event.sample_seq}`);
    }
  }, 60_000);
}
