// R6-06 / R7-08: the cross-command results of a stop_worker claim and the results the host writes
// itself (R22, R40, C1-CON-07, C2-PORT-05). The store double is strict: every draft that reaches
// `completeCommand` is checked with C1's own event validator, and a batch is checked with C1's
// `checkResultBatch`. Nothing here reads source text.
import { afterEach, expect, it } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { COMMIT, EVENT, GOAL, OUTBOX, OUTBOX_B, OUTBOX_C, REVIEW_TASK, TASK } from "./r7-ids.js";

const START = OUTBOX;
const STOP = OUTBOX_B;
const REVIEW = OUTBOX_C;
const OTHER_REVIEW = "o_01ARZ3NDEKTSV4RRFFQ69G5FDV";

const CHECKS = [
  "fresh_clone_tests",
  "scope",
  "tests_untouched",
  "no_new_deps",
  "no_ci_or_lockfile_change",
  "no_skip_only_or_deleted",
  "no_secrets_in_diff",
] as const;

const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => {
  unhandled.push(reason);
});

afterEach(async () => {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
  expect(unhandled, "no unhandled promise rejection").toEqual([]);
});

type Validator = (file: string) => (value: unknown) => { ok: boolean; errors?: unknown };

/** The C1 payload of a draft: its `payload`, or the fields of a flat row that are not envelope fields. */
function payloadOf(draft: Record<string, unknown>): Record<string, unknown> {
  const nested = draft["payload"];
  if (typeof nested === "object" && nested !== null && !Array.isArray(nested)) return nested as Record<string, unknown>;
  const payload: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(draft)) {
    if (!["type", "idem_key", "causation_id", "goal_id"].includes(key)) payload[key] = value;
  }
  return payload;
}

async function strictStore() {
  const { validator } = await importAllOrFail("src/shared-kernel/index.ts", ["validator"]);
  const check = validator as Validator;
  const completed: Array<{ outboxId: string; token: string; drafts: Record<string, unknown>[] }> = [];
  const rejected: string[] = [];
  const failed: Array<{ outboxId: string; token: string; failure: unknown }> = [];
  return {
    completed,
    rejected,
    failed,
    /** C2 `completeCommand` as the contract sees it: an invalid event rejects the whole batch. */
    completeCommand(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]) {
      for (const draft of drafts) {
        const checked = check(`events/${String(draft["type"])}.v1.schema.json`)(payloadOf(draft));
        if (!checked.ok) {
          rejected.push(`${String(draft["type"])}: ${JSON.stringify(checked.errors)}`);
          throw Object.assign(new Error("InvalidEvent"), { code: "InvalidEvent" });
        }
      }
      completed.push({ outboxId, token, drafts: drafts.map((draft) => ({ ...draft })) });
      return { ok: true };
    },
    failCommand(outboxId: string, token: string, failure: unknown) {
      failed.push({ outboxId, token, failure });
      return { ok: true };
    },
  };
}

/** The scheduler-side ports an idle host needs. */
function idlePorts() {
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
      return true;
    },
    takeOverForKill() {},
    advance() {},
    listIncompleteKills() {
      return [];
    },
    resumeKill() {},
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 12; index += 1) await Promise.resolve();
}

const reviewPayload = (outcome: "checks_failed" | "timeout", freshDetail: string, pendingDetail: string) => ({
  task_id: REVIEW_TASK,
  outbox_id: REVIEW,
  target_task_ids: [TASK],
  mode: "final",
  plan_version: 0,
  head: COMMIT,
  checks: CHECKS.map((id) => ({ id, ok: false, detail: id === "fresh_clone_tests" ? freshDetail : pendingDetail })),
  failed: [...CHECKS],
  outcome,
});

/** The `run_review` command as C1 shapes it: what the reviewed tasks, the plan version and the head are. */
const REVIEW_COMMAND = {
  task_id: REVIEW_TASK,
  mode: "step",
  target_task_ids: [TASK],
  plan_version: 3,
  base: "b".repeat(40),
  head: COMMIT,
  diff_artifacts: [`artifact:${"c".repeat(64)}`],
  scope_globs: ["src/**"],
  acceptance: { argv: "npm test", argv_sha256: "a".repeat(64) },
};

it("R22: the stop executor's worker.exited{crashed} for an exhausted start_worker reaches completeCommand untouched under the stop claim, and it is a shape C1 accepts", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  const { validator } = await importAllOrFail("src/shared-kernel/index.ts", ["validator"]);
  const store = await strictStore();
  const R22 = {
    type: "worker.exited",
    task_id: TASK,
    outbox_id: START,
    causation_id: EVENT,
    idem_key: `${START}:worker.exited`,
    payload: {
      task_id: TASK,
      outbox_id: START,
      exit_code: null,
      signal: null,
      reason: "crashed",
      duration_ms: 0,
      detail: "start_worker dead{claims_exhausted}; no process left",
    },
  };
  const host = createOrchestrationHost({
    ...idlePorts(),
    claim(lane: string) {
      if (lane !== "stop") return undefined;
      return { goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: STOP, claim_token: "stop-tok", task_id: TASK };
    },
    execute() {
      return Promise.resolve({ kind: "complete", drafts: [R22] });
    },
    recover() {
      return Promise.resolve({ kind: "complete", drafts: [] });
    },
    confirmGone() {
      return true;
    },
    completeCommand: store.completeCommand,
    failCommand: store.failCommand,
  });
  host.doorbell();
  await flushMicrotasks();
  // Authorized by the stop claim, correlated to the start_worker: nothing added, dropped or rewritten.
  expect(store.completed).toEqual([{ outboxId: STOP, token: "stop-tok", drafts: [R22] }]);
  expect(store.rejected).toEqual([]);
  expect(validator("events/worker.exited.v1.schema.json")(R22.payload)).toMatchObject({ ok: true });

  // What the R6 case accepted is not a worker.exited C1 knows: `stopped` is no exit reason.
  const forged = validator("events/worker.exited.v1.schema.json")({ ...R22.payload, reason: "stopped" });
  expect(forged.ok).toBe(false);
});

it("R40: the stop executor's review.rejected{checks_failed} for an exhausted run_review reaches completeCommand untouched, with the run_review's id and the review.result key", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  const { checkResultBatch, validator } = await importAllOrFail("src/shared-kernel/index.ts", ["checkResultBatch", "validator"]);
  const store = await strictStore();
  const payload = reviewPayload("checks_failed", "interrupted; not rerun", "not run (checks_failed)");
  const R40 = {
    type: "review.rejected",
    task_id: REVIEW_TASK,
    outbox_id: REVIEW,
    causation_id: EVENT,
    idem_key: `${REVIEW}:review.result`,
    payload,
  };
  const host = createOrchestrationHost({
    ...idlePorts(),
    claim(lane: string) {
      if (lane !== "stop") return undefined;
      return { goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: STOP, claim_token: "stop-tok", task_id: REVIEW_TASK };
    },
    execute() {
      return Promise.resolve({ kind: "complete", drafts: [R40] });
    },
    recover() {
      return Promise.resolve({ kind: "complete", drafts: [] });
    },
    confirmGone() {
      return true;
    },
    completeCommand: store.completeCommand,
    failCommand: store.failCommand,
  });
  host.doorbell();
  await flushMicrotasks();
  expect(store.completed).toEqual([{ outboxId: STOP, token: "stop-tok", drafts: [R40] }]);
  expect(store.rejected).toEqual([]);
  expect(validator("events/review.rejected.v1.schema.json")(payload)).toMatchObject({ ok: true });

  // C1's own batch rule: authorized by the stop claim, correlated to the dead run_review of the
  // same review Task, seven checks, the interrupted-review detail.
  const claim = { kind: "stop_worker", outbox_id: STOP, task_id: REVIEW_TASK };
  const target = { kind: "run_review", outbox_id: REVIEW, task_id: REVIEW_TASK, state: "dead", error_code: "claims_exhausted", has_result: false, review_started: true };
  expect(checkResultBatch(claim, target, [R40])).toEqual({ ok: true });
  // Mismatched keys are refused: the stop command's own id, or another review's id.
  expect(checkResultBatch(claim, target, [{ type: "review.rejected", ...payload, outbox_id: STOP }])).toEqual({ code: "correlation_must_be_target" });
  expect(checkResultBatch(claim, target, [{ type: "review.rejected", ...payload, outbox_id: OTHER_REVIEW }])).toEqual({ code: "correlation_must_be_target" });
  // So is a review that was not exhausted, or one that already has a result.
  expect(checkResultBatch(claim, { ...target, state: "running" }, [R40])).toEqual({ code: "correlation_must_be_target" });
  expect(checkResultBatch(claim, { ...target, has_result: true }, [R40])).toEqual({ code: "correlation_must_be_target" });
});

it("the worker.exited the host writes after a failed start_worker is a complete C1 event keyed to the start_worker", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  const { validator } = await importAllOrFail("src/shared-kernel/index.ts", ["validator"]);
  const store = await strictStore();
  const host = createOrchestrationHost({
    ...idlePorts(),
    claim(lane: string) {
      if (lane !== "normal") return undefined;
      return { goalId: GOAL, kind: "start_worker", attempts: 1, outbox_id: START, claim_token: "start-tok", task_id: TASK };
    },
    async execute(_command: unknown, ctx: { beginSpawn(): Promise<unknown> }) {
      await ctx.beginSpawn();
      throw new Error("executor blew up after intent");
    },
    recover() {
      return Promise.resolve({ kind: "complete", drafts: [] });
    },
    beginSpawn() {
      return { ok: true as const };
    },
    confirmGone() {
      return true;
    },
    cleanup() {
      return { confirmed_gone: true };
    },
    completeCommand: store.completeCommand,
    failCommand: store.failCommand,
  });
  host.doorbell();
  await flushMicrotasks();
  expect(store.rejected).toEqual([]);
  expect(store.failed).toEqual([]);
  expect(store.completed).toEqual([{
    outboxId: START,
    token: "start-tok",
    drafts: [{
      type: "worker.exited",
      v: 1,
      actor: "host",
      task_id: TASK,
      causation_id: null,
      idem_key: `${START}:worker.exited`,
      payload: {
        task_id: TASK,
        outbox_id: START,
        exit_code: null,
        signal: null,
        reason: "crashed",
        duration_ms: 0,
        detail: "executor failed",
      },
    }],
  }]);
  expect(validator("events/worker.exited.v1.schema.json")(payloadOf(store.completed[0]?.drafts[0] ?? {}))).toMatchObject({ ok: true });
});

it("the review.rejected the host writes at a run_review's hard deadline is a complete C1 event keyed to the run_review", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  const { checkResultBatch, validator } = await importAllOrFail("src/shared-kernel/index.ts", ["checkResultBatch", "validator"]);
  const store = await strictStore();
  let fire: (() => void) | undefined;
  const host = createOrchestrationHost({
    ...idlePorts(),
    claim(lane: string) {
      if (lane !== "normal") return undefined;
      return {
        goalId: GOAL,
        kind: "run_review",
        attempts: 1,
        outbox_id: REVIEW,
        claim_token: "review-tok",
        task_id: REVIEW_TASK,
        payload: REVIEW_COMMAND,
      };
    },
    execute() {
      return new Promise(() => undefined);
    },
    recover() {
      return Promise.resolve({ kind: "complete", drafts: [] });
    },
    scheduleTimer(_delayMs: number, callback: () => void) {
      fire = callback;
      return () => undefined;
    },
    confirmGone() {
      return true;
    },
    cleanup() {
      return { confirmed_gone: true };
    },
    completeCommand: store.completeCommand,
    failCommand: store.failCommand,
  });
  host.doorbell();
  await flushMicrotasks();
  expect(store.completed).toEqual([]);
  expect(typeof fire).toBe("function");
  fire?.();
  host.doorbell();
  await flushMicrotasks();
  expect(store.rejected).toEqual([]);
  // The reviewed Tasks, the mode, the plan version and the head come from the run_review command
  // the claim carries; nothing of it is a placeholder.
  const draft = {
    type: "review.rejected",
    v: 1,
    actor: "reviewer",
    task_id: REVIEW_TASK,
    causation_id: null,
    idem_key: `${REVIEW}:review.result`,
    payload: {
      task_id: REVIEW_TASK,
      outbox_id: REVIEW,
      target_task_ids: [TASK],
      mode: "step",
      plan_version: 3,
      head: COMMIT,
      checks: CHECKS.map((id) => ({ id, ok: false, detail: id === "fresh_clone_tests" ? "executor hard deadline" : "not run (timeout)" })),
      failed: [...CHECKS],
      outcome: "timeout",
    },
  };
  expect(store.completed).toEqual([{ outboxId: REVIEW, token: "review-tok", drafts: [draft] }]);
  expect(validator("events/review.rejected.v1.schema.json")(draft.payload)).toMatchObject({ ok: true });
  expect(checkResultBatch({ kind: "run_review", outbox_id: REVIEW }, { kind: "run_review", outbox_id: REVIEW }, [draft])).toEqual({ ok: true });
});

it("a worker.exited the start_worker executor reports without its envelope fields gets the Task, the command and the key C1 fixes, and keeps its own facts", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  const store = await strictStore();
  const host = createOrchestrationHost({
    ...idlePorts(),
    claim(lane: string) {
      if (lane !== "normal") return undefined;
      return { goalId: GOAL, kind: "start_worker", attempts: 1, outbox_id: START, claim_token: "start-tok", task_id: TASK };
    },
    execute() {
      return Promise.resolve({
        kind: "complete",
        drafts: [{ type: "worker.exited", reason: "exited", exit_code: 0, signal: null, duration_ms: 1_200, detail: "" }],
      });
    },
    recover() {
      return Promise.resolve({ kind: "complete", drafts: [] });
    },
    confirmGone() {
      return true;
    },
    completeCommand: store.completeCommand,
    failCommand: store.failCommand,
  });
  host.doorbell();
  await flushMicrotasks();
  expect(store.rejected).toEqual([]);
  expect(store.completed).toEqual([{
    outboxId: START,
    token: "start-tok",
    drafts: [{
      type: "worker.exited",
      v: 1,
      actor: "host",
      task_id: TASK,
      causation_id: null,
      idem_key: `${START}:worker.exited`,
      payload: {
        task_id: TASK,
        outbox_id: START,
        exit_code: 0,
        signal: null,
        reason: "exited",
        duration_ms: 1_200,
        detail: "",
      },
    }],
  }]);
});
