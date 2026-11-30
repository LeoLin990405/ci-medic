// C2 test-data builders (`03` §5.6): every default is a valid draft or command payload for the
// C1 contracts; tests derive invalid variants from these. A draft is an event without the fields
// the store assigns (`goal_id`, `goal_seq`, `id`, `ts`, `payload_sha256`, `prev_hash`, `hash`).
import { randomBytes, createHash } from "node:crypto";
import { CHECK_IDS, COMMAND_PAYLOAD, CROCKFORD, EVENT_ACTOR, EVENT_PAYLOAD, aLimitsSnapshot, clone, type EventType } from "../builders.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

/** A fresh C1-CON-01 ID (`<prefix>_` + 26 Crockford characters, ULID-shaped). */
export function newId(prefix: "g" | "t" | "e" | "o" | "r" | "turn"): string {
  const time = Date.now();
  let t = time;
  let head = "";
  for (let i = 0; i < 10; i++) {
    head = CROCKFORD[t % 32] + head;
    t = Math.floor(t / 32);
  }
  const tail = [...randomBytes(16)].map((b) => CROCKFORD[b % 32]).join("");
  return `${prefix}_${head}${tail}`;
}
export const newTask = () => newId("t");
export const newRequest = () => newId("r");
export const newKillId = () => `kill-${randomBytes(16).toString("hex")}`;
export const sha256 = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
export const hex40 = (seed: string) => sha256(seed).slice(0, 40);

/** The C1-CON-05 `limits_snapshot` with all 18 keys (v6.2 adds `guard_output_bytes_max`). */
export const limits18 = () => ({ ...aLimitsSnapshot(), guard_output_bytes_max: 65536 });

export interface ReceivedOpts {
  externalRef?: string;
  requestHash?: string;
  source?: "api" | "github";
  objective?: string;
  evidence?: string[];
  maxWorkerRuns?: number;
  idemKey?: string;
}

/** A valid `goal.received` draft; `idem_key` is `root:goal.received` (C2-ADM-01, C3 V-12). */
export function receivedDraft(o: ReceivedOpts = {}): Json {
  const payload = EVENT_PAYLOAD["goal.received"]();
  payload.source = o.source ?? "api";
  payload.external_ref = o.externalRef ?? `ext-${randomBytes(6).toString("hex")}`;
  payload.request_hash = o.requestHash ?? sha256(payload.external_ref);
  payload.limits_snapshot = limits18();
  payload.mock_output = null;
  if (o.objective !== undefined) payload.objective = o.objective;
  if (o.evidence) payload.evidence = o.evidence;
  if (o.maxWorkerRuns !== undefined) payload.budget.max_worker_runs = o.maxWorkerRuns;
  return { type: "goal.received", v: 1, actor: EVENT_ACTOR["goal.received"].ok, task_id: null, causation_id: null, idem_key: o.idemKey ?? "root:goal.received", payload };
}

/** The `stopped_draft` of C2-ADM-02 (content fixed by the store; this is what C7 passes). */
export const stoppedAtSubmission = () => ({
  type: "goal.stopped",
  v: 1,
  actor: "host",
  payload: { reason: "sandbox_unavailable", summary: "container sandbox required for untrusted target", side_effects: [] },
});

export interface DraftOpts {
  payload?: Json;
  actor?: string;
  task?: string | null;
  cause?: string | null;
  idem?: string;
}

/** A draft of `type` from the C1 valid sample, with `payload` fields merged over it. */
export function draft(type: EventType, o: DraftOpts = {}): Json {
  const payload = { ...EVENT_PAYLOAD[type](), ...(o.payload ?? {}) };
  const task = o.task !== undefined ? o.task : typeof payload.task_id === "string" ? payload.task_id : null;
  if (task !== null && "task_id" in payload) payload.task_id = task;
  return {
    type,
    v: 1,
    actor: o.actor ?? EVENT_ACTOR[type].ok,
    task_id: task,
    causation_id: o.cause ?? null,
    idem_key: o.idem ?? `${type}:${randomBytes(6).toString("hex")}`,
    payload,
  };
}

// ---------- executor drafts bound to a command ----------
export interface Bound {
  task: string;
  outbox: string;
  cause: string;
  token?: string;
}

export const startedDraft = (b: Bound) =>
  draft("worker.started", { task: b.task, cause: b.cause, idem: `${b.outbox}:worker.started`, payload: { outbox_id: b.outbox, claim_token: b.token ?? "c".repeat(32) } });

export const outputDraft = (b: Pick<Bound, "task" | "cause">, line = 1, text = "editing src/cart.ts", actor = "worker:mock") =>
  draft("worker.output", { task: b.task, cause: b.cause, actor, idem: `worker.output:${b.task}:${line}`, payload: { line_no: line, text } });

export const progressDraft = (b: Bound, sampleSeq: number, treeHash = hex40("tree-a"), changedFiles = 1, idem?: string) =>
  draft("worker.progress", {
    task: b.task,
    cause: b.cause,
    idem: idem ?? `worker.progress:${b.outbox}:${sampleSeq}`,
    payload: { outbox_id: b.outbox, sample_seq: sampleSeq, tree_hash: treeHash, changed_files: changedFiles },
  });

export const exitedDraft = (b: Bound, reason: "exited" | "timeout" | "killed" | "crashed" | "cancelled" = "exited", extra: Json = {}) =>
  draft("worker.exited", {
    task: b.task,
    cause: b.cause,
    idem: `${extra.outbox_id ?? b.outbox}:worker.exited`,
    payload: { outbox_id: b.outbox, reason, exit_code: reason === "crashed" ? null : 0, signal: null, ...extra },
  });

export const evidenceDraft = (b: Bound, extra: Json = {}) =>
  draft("task.evidence", { task: b.task, cause: b.cause, idem: `${b.outbox}:task.evidence`, payload: { outbox_id: b.outbox, ...extra } });

export const l0Draft = (b: Bound, extra: Json = {}) =>
  draft("guard.escalated", {
    task: b.task,
    cause: b.cause,
    idem: `guard.escalated:l0:${b.outbox}`,
    payload: { level: "terminate", detector: "resource_memory", task_id: b.task, turn_id: null, observed: 900, threshold: 512, detail: "memory over limit", ...extra },
  });

export interface ReviewBound extends Bound {
  targets: string[];
  head?: string;
}

const reviewBase = (b: ReviewBound) => ({ task_id: b.task, outbox_id: b.outbox, target_task_ids: b.targets, mode: "step", plan_version: 0, head: b.head ?? hex40("head") });

export const reviewStartedDraft = (b: ReviewBound) => draft("review.started", { task: b.task, cause: b.cause, actor: "reviewer", idem: `${b.outbox}:review.started`, payload: reviewBase(b) });

/** The R40 `review.rejected{checks_failed}`: seven checks, `fresh_clone_tests.detail = "interrupted; not rerun"`. */
export const interruptedReviewDraft = (b: ReviewBound) => {
  const checks = CHECK_IDS.map((id) => (id === "fresh_clone_tests" ? { id, ok: false, detail: "interrupted; not rerun" } : { id, ok: true, detail: `check ${id} ok` }));
  return draft("review.rejected", {
    task: b.task,
    cause: b.cause,
    actor: "reviewer",
    idem: `${b.outbox}:review.result`,
    payload: { ...reviewBase(b), checks, failed: ["fresh_clone_tests"], outcome: "checks_failed" },
  });
};

export const reviewPassedDraft = (b: ReviewBound) =>
  draft("review.passed", {
    task: b.task,
    cause: b.cause,
    actor: "reviewer",
    idem: `${b.outbox}:review.result`,
    payload: { ...reviewBase(b), checks: CHECK_IDS.map((id) => ({ id, ok: true, detail: `check ${id} ok` })) },
  });

// ---------- command payloads (C1-CON-07) ----------
export function startPayload(task: string, extra: Json = {}): Json {
  return { ...clone(COMMAND_PAYLOAD.start_worker()), task_id: task, workspace_ref: `ws/${task.slice(2, 20)}`, ...extra };
}
export function stopPayload(task: string, reason: "kill" | "timeout" | "stop" = "stop"): Json {
  return { task_id: task, reason, grace_ms: reason === "kill" ? 2000 : 5000 };
}
export function reviewPayload(task: string, targets: string[], extra: Json = {}): Json {
  return { ...clone(COMMAND_PAYLOAD.run_review()), task_id: task, target_task_ids: targets, ...extra };
}

/** The `task.created` draft for a worker or reviewer task. */
export function taskCreatedDraft(task: string, cause: string, role: "worker" | "reviewer" = "worker", extra: Json = {}): Json {
  return draft("task.created", {
    task,
    cause,
    idem: `task.created:${task}`,
    payload: { role, executor: role === "worker" ? "mock" : "review", workspace_ref: `ws/${task.slice(2, 20)}`, ...extra },
  });
}

export function enqueuedDraft(outbox: string, kind: "start_worker" | "stop_worker" | "run_review", task: string, idem: string, cause: string): Json {
  return draft("outbox.enqueued", { task, cause, idem: `outbox.enqueued:${outbox}`, payload: { outbox_id: outbox, kind, task_id: task, idem_key: idem } });
}

export function finishedDraft(cause: string): Json {
  return draft("goal.finished", { task: null, cause, idem: "goal.finished", payload: { outcome: "fixed", summary: "CI passes again", evidence: [] } });
}
export function stoppedDraft(cause: string, reason = "kill_switch", idem = "goal.stopped"): Json {
  return draft("goal.stopped", { task: null, cause, idem, payload: { reason, summary: `stopped: ${reason}`, side_effects: [] } });
}
