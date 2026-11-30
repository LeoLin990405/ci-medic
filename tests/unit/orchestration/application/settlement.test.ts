// Token-fenced settlement: Completion.kind, spawn intent, and one hard-deadline write.
import { formalAllowedTools, formalDetectRunaway } from "./r6-helpers.js";
import { expect, it } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OUTBOX_A = "o_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OUTBOX_B = "o_01ARZ3NDEKTSV4RRFFQ69G5FBV";
const TASK_A = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
/** What the stream holds: this command's start, its Task's output, and another command's start. */
const STREAM = [
  { goal_seq: 1, type: "goal.received", payload: { objective: "fix" } },
  { goal_seq: 2, type: "worker.started", payload: { task_id: TASK_A, outbox_id: OUTBOX_A, handle: "h-1" } },
  { goal_seq: 3, type: "worker.output", payload: { task_id: TASK_A, text: "line" } },
  { goal_seq: 4, type: "worker.started", payload: { task_id: "t_other", outbox_id: OUTBOX_B, handle: "h-2" } },
];
/** The trace C4 builds for the reclaimed command from the persisted stream (R7-07). */
const PRIOR = {
  spawn_intent_at: "2026-01-01T00:00:00.125Z",
  spawn_host: "host-1",
  events_for_outbox: [STREAM[1], STREAM[2]],
  // Discovering live processes is the executor's own step; the host lists nothing it cannot know.
  discovered: [],
};

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function idle(): Record<string, unknown> {
  return {
    renewLease() {},
    advanceGoal() {},
    listGoalsToAdvance() {
      return [];
    },
    writeHeartbeat() {},
    listKillPending() {
      return [];
    },
    tryLock() {
      return false;
    },
    takeOverForKill() {},
    advance() {},
    listIncompleteKills() {
      return [];
    },
    resumeKill() {},
  };
}

it("schedules retry for a Completion retry and keeps a permanent dead code", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", [
    "createOrchestrationHost",
  ]);
  const failed: unknown[] = [];
  const completed: unknown[] = [];
  let phase: "retry" | "dead" = "retry";
  const host = createOrchestrationHost({
    ...idle(),
    claim(lane: string) {
      if (lane !== "normal") return undefined;
      const token = phase === "retry" ? "tok-retry" : "tok-dead";
      return {
        goalId: GOAL_A,
        kind: "start_worker",
        attempts: 1,
        outbox_id: OUTBOX_A,
        claim_token: token,
      };
    },
    execute() {
      if (phase === "retry") {
        return Promise.resolve({ kind: "retry", error: "temporary", delay_ms: 250 });
      }
      return Promise.resolve({ kind: "dead", error: "box missing", error_code: "sandbox_unavailable" });
    },
    recover() {
      return Promise.resolve({ kind: "done", drafts: [] });
    },
    confirmGone() {
      return true;
    },
    completeCommand(_outboxId: string, _token: string, drafts: readonly unknown[]) {
      completed.push(drafts);
    },
    failCommand(outboxId: string, token: string, failure: unknown) {
      failed.push({ outboxId, token, failure });
    },
  });
  host.doorbell();
  await flushMicrotasks();
  expect(completed).toEqual([]);
  // R21-05: ordinary retry backoff is host-computed (C4-DSP-03), not the executor's delay_ms 250.
  expect(failed).toHaveLength(1);
  expect(failed[0]).toMatchObject({ outboxId: OUTBOX_A, token: "tok-retry" });
  const retryFailure = (failed[0] as { failure: { retry_in_ms?: number; error?: string } }).failure;
  expect(retryFailure.error).toBe("temporary");
  expect(retryFailure.retry_in_ms).toBeGreaterThanOrEqual(500);
  expect(retryFailure.retry_in_ms).toBeLessThanOrEqual(1_500);
  phase = "dead";
  host.doorbell();
  await flushMicrotasks();
  expect(failed[1]).toEqual({
    outboxId: OUTBOX_A,
    token: "tok-dead",
    failure: { dead: { error_code: "sandbox_unavailable", error: "box missing" } },
  });
});

it("cleans up a throw after beginSpawn instead of writing dead", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", [
    "createOrchestrationHost",
  ]);
  const completed: unknown[] = [];
  const failed: unknown[] = [];
  const cleaned: string[] = [];
  let began = false;
  const host = createOrchestrationHost({
    ...idle(),
    claim(lane: string) {
      if (lane !== "normal") return undefined;
      return { goalId: GOAL_A, kind: "start_worker", attempts: 1, outbox_id: OUTBOX_A, claim_token: "tok-spawn", task_id: TASK_A };
    },
    async execute(_command: unknown, ctx: { beginSpawn?: () => Promise<unknown> }) {
      if (typeof ctx.beginSpawn !== "function") throw new Error("missing beginSpawn");
      await ctx.beginSpawn();
      began = true;
      throw new Error("executor blew up after intent");
    },
    recover() {},
    beginSpawn() {
      return { ok: true as const };
    },
    confirmGone() {
      return false;
    },
    cleanup() {
      cleaned.push("cleanup");
      return { confirmed_gone: true };
    },
    completeCommand(_outboxId: string, token: string, drafts: readonly { type?: string; reason?: string; detail?: string }[]) {
      completed.push({ token, drafts });
    },
    failCommand(_outboxId: string, token: string, failure: unknown) {
      failed.push({ token, failure });
    },
  });
  host.doorbell();
  await flushMicrotasks();
  await flushMicrotasks();
  expect(began).toBe(true);
  expect(cleaned).toEqual(["cleanup"]);
  expect(failed).toEqual([]);
  expect(completed).toEqual([
    {
      token: "tok-spawn",
      // The host's own result is a complete C1 event: the Task of the claim and the key C1-CON-07
      // fixes for the start_worker (R7-08).
      drafts: [{
        type: "worker.exited",
        v: 1,
        actor: "host",
        task_id: TASK_A,
        causation_id: null,
        idem_key: `${OUTBOX_A}:worker.exited`,
        payload: {
          task_id: TASK_A,
          outbox_id: OUTBOX_A,
          exit_code: null,
          signal: null,
          reason: "crashed",
          duration_ms: 0,
          detail: "executor failed",
        },
      }],
    },
  ]);
});

it("settles one hard-deadline result after confirmGone flips from false to cleanup true", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", [
    "createOrchestrationHost",
  ]);
  const completed: unknown[] = [];
  const failed: unknown[] = [];
  let fire: (() => void) | undefined;
  let confirms = 0;
  const host = createOrchestrationHost({
    ...idle(),
    claim(lane: string) {
      if (lane !== "normal") return undefined;
      return { goalId: GOAL_A, kind: "start_worker", attempts: 1, outbox_id: OUTBOX_A, claim_token: "tok-hung", task_id: TASK_A };
    },
    execute(_command: unknown, ctx: { signal?: { aborted: boolean } }) {
      expect(ctx.signal?.aborted).toBe(false);
      return new Promise(() => {});
    },
    recover() {},
    scheduleTimer(_delayMs: number, callback: () => void) {
      fire = callback;
      return () => {
        fire = undefined;
      };
    },
    confirmGone() {
      confirms += 1;
      return false;
    },
    cleanup() {
      return { confirmed_gone: true };
    },
    completeCommand(_outboxId: string, token: string, drafts: readonly unknown[]) {
      completed.push({ token, drafts });
    },
    failCommand(_outboxId: string, token: string, failure: unknown) {
      failed.push(failure);
    },
  });
  host.doorbell();
  fire?.();
  host.tick(0);
  await flushMicrotasks();
  expect(confirms).toBeGreaterThan(0);
  expect(failed).toEqual([]);
  expect(completed).toEqual([
    {
      token: "tok-hung",
      drafts: [{
        type: "worker.exited",
        v: 1,
        actor: "host",
        task_id: TASK_A,
        causation_id: null,
        idem_key: `${OUTBOX_A}:worker.exited`,
        payload: {
          task_id: TASK_A,
          outbox_id: OUTBOX_A,
          exit_code: null,
          signal: null,
          reason: "timeout",
          duration_ms: 0,
          detail: "executor hard deadline",
        },
      }],
    },
  ]);
  const again = completed.length;
  fire?.();
  host.tick(1);
  await flushMicrotasks();
  expect(completed).toHaveLength(again);
});

it("does not write again when the claim token is stale or the settlement write fails", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", [
    "createOrchestrationHost",
  ]);
  const notes: string[] = [];
  const failed: unknown[] = [];
  let mode: "stale" | "throw" = "stale";
  let writes = 0;
  const host = createOrchestrationHost({
    ...idle(),
    claim(lane: string) {
      if (lane !== "normal") return undefined;
      return {
        goalId: GOAL_A,
        kind: "start_worker",
        attempts: 1,
        outbox_id: OUTBOX_A,
        claim_token: mode === "stale" ? "tok-old" : "tok-db",
      };
    },
    execute() {
      return Promise.resolve({ kind: "complete", drafts: [{ type: "worker.started" }] });
    },
    recover() {},
    confirmGone() {
      return true;
    },
    completeCommand() {
      writes += 1;
      if (mode === "throw") throw new Error("db write failed");
      return { ok: false, reason: "stale_claim" };
    },
    failCommand(_outboxId: string, token: string, failure: unknown) {
      failed.push({ token, failure });
    },
    onExecutorError(line: string) {
      notes.push(line);
    },
  });
  host.doorbell();
  await flushMicrotasks();
  expect(writes).toBe(1);
  expect(failed).toEqual([]);
  expect(notes.join("\n")).toContain("command.stale_completion");
  mode = "throw";
  host.doorbell();
  await flushMicrotasks();
  expect(writes).toBe(2);
  expect(failed).toEqual([]);
  expect(notes.join("\n")).toContain("db write failed");
});

it("passes a token-bound context and the persisted prior trace into recover", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const seen: Array<{ prior: unknown; live: boolean; spawn: boolean; progress: boolean; clock: boolean; scope: boolean; open: boolean }> = [];
  const reads: unknown[] = [];
  // C2 hands a command out once: while it is claimed it is not returned to a pull again.
  let claimed = false;
  const store = {
    start() {},
    claimCommands(input: { kinds: string[] }) {
      if (!input.kinds.includes("start_worker") || claimed) return [];
      claimed = true;
      return [{
        goalId: GOAL_A,
        kind: "start_worker" as const,
        attempts: 2,
        outbox_id: OUTBOX_A,
        claim_token: "tok-prior",
        task_id: TASK_A,
        spawn_intent_at: "2026-01-01T00:00:00.125Z",
        spawn_host: "host-1",
      }];
    },
    completeCommand() {
      return { ok: true };
    },
    failCommand() {
      return { ok: true };
    },
    withGoalTx(_goalId: string, _lease: unknown, run: (tx: unknown) => unknown) {
      return run({});
    },
    withEmergencyTx(_goalId: string, run: (tx: unknown) => unknown) {
      return run({});
    },
    subscribe() {
      return () => undefined;
    },
    recordHeartbeat() {},
    listKillPending() { return []; },
    takeOverForKill() {},
    resumeKill() {},
    // R19-H1: the resume scan's listing is a required port at start-up, like the three above.
    listIncompleteKills() { return []; },
    // The frozen C2 read, exclusive `after_seq`: the trace comes from the persisted stream.
    async readEvents(goalId: string, afterSeq: number, limit: number) {
      reads.push([goalId, afterSeq, limit]);
      return STREAM.filter((event) => event.goal_seq > afterSeq).slice(0, limit);
    },
  };
  const factory = Object.assign(() => {
    throw new Error("zero-arg factory");
  }, {
    create() {
      return store;
    },
  });
  const wired = wireLiveHost({
    domain: {
      EventStoreFactory: factory,
      Goal: { rehydrate() { return {}; } },
      step() { return { state: {}, effects: [] }; },
      projection() { return {}; },
      detectRunaway: formalDetectRunaway,
      allowedTools: formalAllowedTools,
      emergencyStop() { return []; },
      check() { return { allow: true }; },
      AgentRuntime: { runTurn() { return Promise.resolve({}); } },
      ContextBuilder: { build() { return { prompt_version: "p3", system: "s", user: "u" }; } },
    },
    registry: {
      create() {
        return {
          port: {
            execute() {
              return Promise.resolve({ kind: "done", drafts: [] });
            },
            recover(_command: { claim_token?: string }, prior: unknown, ctx: Record<string, unknown>) {
              const now = ctx["nowMs"];
              const scope = ctx["scope"];
              seen.push({
                prior,
                live: typeof ctx["assertLive"] === "function",
                spawn: typeof ctx["beginSpawn"] === "function",
                progress: typeof ctx["appendProgress"] === "function",
                clock: typeof now === "function" && typeof now() === "number",
                scope: typeof scope === "object" && scope !== null && (scope as { goal_id?: string }).goal_id === GOAL_A,
                open: (ctx["signal"] as { aborted?: boolean } | undefined)?.aborted === false,
              });
              return Promise.resolve({ kind: "retry", error: "foreign", delay_ms: 1000 });
            },
            cleanup() {
              return Promise.resolve({ confirmed_gone: true });
            },
          },
        };
      },
    },
    faults: { hit() {}, async pause() {} },
    holder: "host-1",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  wired.host.doorbell();
  for (let round = 0; round < 6; round += 1) await flushMicrotasks();
  // The trace was awaited from the first event on, in one page of at most 500.
  expect(reads).toEqual([[GOAL_A, 0, 500]]);
  expect(seen).toEqual([
    { prior: PRIOR, live: true, spawn: true, progress: true, clock: true, scope: true, open: true },
  ]);
});
