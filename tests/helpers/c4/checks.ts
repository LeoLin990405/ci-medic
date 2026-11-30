import { expect } from "vitest";
import { CHECK_IDS, EVENT_PAYLOAD } from "../builders.js";
import { outputDraft } from "../c2/builders.js";
import { lit } from "../c7/pg.js";
import { waitFor, type World } from "./world.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

export const payload = (type: keyof typeof EVENT_PAYLOAD) => structuredClone(EVENT_PAYLOAD[type]());

export function eventDraft(type: string, eventPayload: Json, idemKey: string, actor = "host"): Json {
  return { type, actor, payload: eventPayload, idem_key: idemKey };
}

export async function appendWorkerOutputs(w: World, claim: Json, count: number, firstLine = 1): Promise<void> {
  const cause = claim.enqueued_event_id ?? (await w.events(claim.goal_id))[0]?.id;
  if (typeof cause !== "string") throw new Error("worker output fixture is missing its causal event");
  const bound = { task: claim.task_id, cause };
  const drafts = Array.from({ length: count }, (_, index) =>
    outputDraft(bound, firstLine + index, `synthetic output ${firstLine + index}`));
  await w.store.appendCommandEvents(claim.outbox_id, claim.claim_token, drafts);
}

export function expectOnly(events: Json[], type: string, count: number): Json[] {
  const found = events.filter((e) => e.type === type);
  expect(found.map((e) => e.payload)).toHaveLength(count);
  return found;
}

export function expectNoOverlap(w: World): void {
  expect(w.overlapMarkers()).toEqual([]);
  const starts = w.lifecycle((r) => r.kind === "start" && r.task_id);
  for (const taskId of new Set(starts.map((r) => r.task_id))) {
    const groups = w.lifecycle((r) => r.task_id === taskId && (r.kind === "start" || r.kind === "exit"));
    const intervals: Array<{ start: number; end: number | null }> = [];
    for (const row of groups) {
      if (row.kind === "start") intervals.push({ start: Number(row.mono), end: null });
      else {
        const open = intervals.findLast((x) => x.end === null && (!row.pgid || x.start <= Number(row.mono)));
        if (open) open.end = Number(row.mono);
      }
    }
    for (let i = 1; i < intervals.length; i++) {
      const previous = intervals[i - 1];
      expect(previous.end === null || intervals[i].start >= previous.end, `worker intervals overlap for ${taskId}`).toBe(true);
    }
  }
}

export function expectCancelledReview(event: Json): void {
  expect(event.type).toBe("review.rejected");
  expect(event.payload.outcome).toBe("cancelled");
  expect(event.payload.checks).toHaveLength(7);
  expect(event.payload.checks.map((c: Json) => c.id).sort()).toEqual([...CHECK_IDS].sort());
  expect(event.payload.checks.every((c: Json) => c.ok === false)).toBe(true);
  expect([...event.payload.failed].sort()).toEqual([...CHECK_IDS].sort());
  for (const check of event.payload.checks) {
    expect(check.detail).toBe(check.id === "fresh_clone_tests" ? "cancelled by kill" : "not run (cancelled)");
  }
}

export function expectInterruptedReview(event: Json, detail = "interrupted; not rerun"): void {
  expect(event.type).toBe("review.rejected");
  expect(event.payload.outcome).toBe("checks_failed");
  expect(event.payload.checks).toHaveLength(7);
  expect(event.payload.checks.find((c: Json) => c.id === "fresh_clone_tests")?.detail).toBe(detail);
  expect([...event.payload.failed].sort()).toEqual(event.payload.checks.filter((c: Json) => !c.ok).map((c: Json) => c.id).sort());
}

export async function expectTerminal(w: World, goalId: string, state: string, reasonOrOutcome: string, timeoutMs = 120_000): Promise<Json> {
  const goal = await w.waitTerminal(goalId, timeoutMs);
  expect(goal.state).toBe(state);
  expect(state === "finished" ? goal.outcome : goal.stop_reason).toBe(reasonOrOutcome);
  return goal;
}

export async function cursor(w: World, goalId: string): Promise<number> {
  const admin = await w.testDatabase.admin();
  try {
    const [row] = await admin.query(`SELECT seq FROM cursors WHERE consumer = 'scheduler' AND goal_id = ${lit(goalId)}`);
    return Number(row?.seq ?? 0);
  } finally {
    await admin.close();
  }
}

export async function deadLetters(w: World, goalId: string): Promise<Json[]> {
  const admin = await w.testDatabase.admin();
  try {
    return await admin.query(`SELECT consumer, goal_seq AS seq, detector
      FROM dead_letters WHERE goal_id = ${lit(goalId)} ORDER BY goal_seq, consumer`);
  } finally {
    await admin.close();
  }
}

export async function waitLog(w: World, msg: string, count = 1, timeoutMs = 30_000): Promise<Json[]> {
  return waitFor(() => {
    const rows = w.log(msg);
    return rows.length >= count ? rows : null;
  }, `${count} log lines ${msg}`, timeoutMs);
}

export function monotonicRecords(w: World, taskId: string): Json[] {
  return w.lifecycle((row) => row.task_id === taskId).sort((a, b) => a.monotonic_ms - b.monotonic_ms);
}
