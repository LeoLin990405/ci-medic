// Pure derivation of the C7-KILL-03 side-effect report from a Goal's event stream.
// Never derives state from goal.stopped.side_effects (mutation check #8).
import { validateEvent, validator } from "../../shared-kernel/index.js";
import { isKillConfirmationEvent, verifyEventsChain } from "../../audit/index.js";
import type { EventEnvelopeRecord } from "../ports/goal-service-ports.js";

export type KillReportRowKind = "worker" | "review";

export interface KillReportRow {
  task_id: string;
  kind: KillReportRowKind;
  workspace: string;
  process: string;
  state: string;
}

export interface KillReportTerminal {
  state: "finished" | "stopped";
  detail: string;
}

export interface KillReport {
  goal_id: string;
  rows: KillReportRow[];
  terminal: KillReportTerminal | null;
  confirmed: boolean;
}

interface TaskFacts {
  task_id: string;
  kind: KillReportRowKind;
  workspace_ref: string | null;
  hasStarted: boolean;
  process: string;
  workerExitReason: string | null;
  reviewResult: string | null;
  hasDeadStop: boolean;
  startOutboxIds: Set<string>;
  reviewOutboxIds: Set<string>;
  stopOutboxIds: Set<string>;
  reviewHeadByOutbox: Map<string, string>;
}

function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function strOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function formatHandle(handle: unknown): string {
  const h = asObj(handle);
  if (typeof h["container_name"] === "string" && h["container_name"].length > 0) {
    return h["container_name"];
  }
  if (typeof h["pgid"] === "number" && Number.isSafeInteger(h["pgid"])) {
    return `pgid:${h["pgid"]}`;
  }
  return "-";
}

function isRowConfirmed(state: string): boolean {
  return state === "never_started" || state.startsWith("gone (");
}

function deriveRowState(facts: TaskFacts): string {
  if (facts.kind === "worker") {
    if (facts.workerExitReason === "cancelled" && !facts.hasStarted) {
      return "never_started";
    }
    if (facts.workerExitReason !== null) {
      return `gone (${facts.workerExitReason})`;
    }
    if (facts.hasDeadStop) {
      return "stop_failed";
    }
    return "unknown";
  }
  if (facts.reviewResult !== null) {
    return `gone (${facts.reviewResult})`;
  }
  if (facts.hasDeadStop) {
    return "stop_failed";
  }
  return "unknown";
}

const GOAL_ID_RE = /^g_[0-9A-HJKMNP-TV-Z]{26}$/;

// R27-02 (A1 #2 / A2 #2): stop-relevant event payloads are validated against the frozen C1 contract
// enums (contracts/enums.schema.json). Missing/invalid values are corrupt evidence — never dropped,
// never accepted as arbitrary strings, and never synthesized into a "cleaned up" verdict.
const C1_COMMAND_KINDS = new Set(["start_worker", "stop_worker", "run_review"]);
const C1_WORKER_EXIT_REASONS = new Set(["exited", "timeout", "killed", "crashed", "cancelled"]);
const C1_REVIEW_OUTCOMES = new Set(["checks_failed", "cancelled", "timeout"]);

const C1_STOP_PAYLOAD_VALIDATORS: Readonly<Record<string, ReturnType<typeof validator>>> = {
  "outbox.enqueued": validator("events/outbox.enqueued.v1.schema.json"),
  "worker.started": validator("events/worker.started.v1.schema.json"),
  "worker.exited": validator("events/worker.exited.v1.schema.json"),
  "review.started": validator("events/review.started.v1.schema.json"),
  "review.passed": validator("events/review.passed.v1.schema.json"),
  "review.rejected": validator("events/review.rejected.v1.schema.json"),
  "outbox.dead": validator("events/outbox.dead.v1.schema.json"),
  "goal.finished": validator("events/goal.finished.v1.schema.json"),
  "goal.stopped": validator("events/goal.stopped.v1.schema.json"),
};

const FULL_C1_EVENT_TYPES: ReadonlySet<string> = new Set(Object.keys(C1_STOP_PAYLOAD_VALIDATORS));

// Every C1 event type. A confirmation record whose type is outside this set is corrupt evidence
// (for example a bare `start_worker` enqueue) and cannot be skipped.
const KNOWN_C1_EVENT_TYPES: ReadonlySet<string> = new Set([
  "goal.received",
  "agent.turn.started",
  "agent.tool.called",
  "agent.tool.returned",
  "agent.decision",
  "agent.turn.failed",
  "policy.allowed",
  "policy.rejected",
  "task.created",
  "outbox.enqueued",
  "outbox.dead",
  "worker.started",
  "worker.output",
  "worker.progress",
  "worker.exited",
  "task.evidence",
  "review.started",
  "review.passed",
  "review.rejected",
  "timer.fired",
  "budget.exhausted",
  "guard.escalated",
  "operator.kill",
  "goal.finished",
  "goal.stopped",
]);

/** Derives per-task kill side-effect rows and confirmation verdict solely from events (C7-KILL-03). */
export function deriveKillReport(goalId: string, events: readonly EventEnvelopeRecord[]): KillReport {
  // R25-03 (A2 #2): confirmation requires a well-formed Goal ID and a non-empty, strictly contiguous
  // same-goal event stream (goal_seq 1..N). A foreign-goal terminal event, a gap, or an empty stream
  // MUST leave terminal null and confirmed false so the CLI never deletes pending-kill on bad evidence.
  const invalid = (): KillReport => ({ goal_id: goalId, rows: [], terminal: null, confirmed: false });
  if (!GOAL_ID_RE.test(goalId) || events.length === 0) {
    return invalid();
  }
  let expectedSeq = 1;
  for (const ev of events) {
    if (ev["goal_id"] !== goalId || ev["goal_seq"] !== expectedSeq) {
      return invalid();
    }
    expectedSeq += 1;
  }

  // R32-02: every known event passes full C1 validateEvent BEFORE the hash chain is trusted.
  // A valid digest on a goal.received missing tenant_id or id is still unconfirmed.
  for (const ev of events) {
    if (!isKillConfirmationEvent(ev as unknown as Record<string, unknown>)) return invalid();
  }

  try {
    const chain = verifyEventsChain(goalId, events as readonly Record<string, unknown>[]);
    if (!chain.ok) return invalid();
  } catch {
    return invalid();
  }

  const createdWorkspace = new Map<string, string>();
  const tasksById = new Map<string, TaskFacts>();
  const taskOrder: string[] = [];
  let terminal: KillReportTerminal | null = null;

  const ensureTask = (taskId: string, kind: KillReportRowKind): TaskFacts => {
    const existing = tasksById.get(taskId);
    if (existing) return existing;
    const facts: TaskFacts = {
      task_id: taskId,
      kind,
      workspace_ref: createdWorkspace.get(taskId) ?? null,
      hasStarted: false,
      process: "-",
      workerExitReason: null,
      reviewResult: null,
      hasDeadStop: false,
      startOutboxIds: new Set<string>(),
      reviewOutboxIds: new Set<string>(),
      stopOutboxIds: new Set<string>(),
      reviewHeadByOutbox: new Map<string, string>(),
    };
    tasksById.set(taskId, facts);
    taskOrder.push(taskId);
    return facts;
  };

  for (const ev of events) {
    const type = strOrNull(ev["type"]);
    const payload = asObj(ev["payload"]);
    // R29-01 (A1 #1 / A2 #1): never prefer payload.task_id over the envelope. A conflict is corrupt
    // evidence even before schema validation; the C1 validator then requires an exact match.
    const payloadTask = strOrNull(payload["task_id"]);
    const envelopeTask = ev["task_id"] === null ? null : strOrNull(ev["task_id"]);
    if (payloadTask !== null && envelopeTask !== payloadTask) return invalid();
    const taskId = envelopeTask ?? payloadTask;

    // R30-01: an unknown or corrupted type is never skipped. Stop-decisive types still require the
    // full C1 validator. Other known types stay in the stream so a live Goal projection can confirm.
    if (type === null || !KNOWN_C1_EVENT_TYPES.has(type)) return invalid();
    const sealed =
      typeof ev["tenant_id"] === "string" && typeof ev["id"] === "string" && typeof ev["hash"] === "string";
    if ((FULL_C1_EVENT_TYPES.has(type) || sealed) && !validateEvent(ev).ok) return invalid();

    if (type === "task.created") {
      // R26-01 (A1 #1 / A2 #1): a task.created without a usable task_id is a malformed payload. Fail
      // closed instead of silently dropping the task, so a terminal event + empty table can never confirm.
      if (!taskId) return invalid();
      const ws = strOrNull(payload["workspace_ref"]);
      if (ws) {
        createdWorkspace.set(taskId, ws);
        const existing = tasksById.get(taskId);
        if (existing) existing.workspace_ref = ws;
      }
      continue;
    }

    if (type === "outbox.enqueued") {
      const kind = strOrNull(payload["kind"]);
      // R27-02 (A1 #2 / A2 #2): a missing/invalid kind must NEVER silently drop the enqueue from kill
      // tracking; only the frozen C1 command_kind enum is acceptable evidence.
      if (!kind || !C1_COMMAND_KINDS.has(kind)) return invalid();
      if (kind === "start_worker" || kind === "run_review") {
        // R26-01 (A1 #1 / A2 #1): a start_worker/run_review intent with a missing task_id is malformed;
        // fail closed instead of dropping the task (which would otherwise leave an empty table + terminal
        // event able to confirm cleanup while a worker/review task actually existed).
        if (!taskId) return invalid();
        const facts = ensureTask(taskId, kind === "start_worker" ? "worker" : "review");
        // R28-02 (A1 #2 / A2 #2): record the ORIGINAL enqueued command identity so later results
        // must bind to (kind, task_id, outbox_id), not merely to a task_id.
        const outboxId = strOrNull(payload["outbox_id"]);
        if (!outboxId) return invalid();
        (kind === "start_worker" ? facts.startOutboxIds : facts.reviewOutboxIds).add(outboxId);
      } else if (kind === "stop_worker") {
        // R29-02 (A1 #2 / A2 #2): stop_worker is legal against BOTH worker and review tasks (R40).
        // Record the original command id so a later outbox.dead binds to it instead of discarding
        // the report.
        if (!taskId) return invalid();
        const facts = tasksById.get(taskId);
        if (!facts) return invalid();
        const outboxId = strOrNull(payload["outbox_id"]);
        if (!outboxId) return invalid();
        facts.stopOutboxIds.add(outboxId);
      }
      continue;
    }

    if (type === "review.started") {
      // R29-01 (A2 #1): a review start is stop-decisive evidence. It must bind to the original
      // run_review enqueue; an orphaned review.started fails the stream closed.
      const facts = taskId ? tasksById.get(taskId) : undefined;
      const reviewOutboxId = strOrNull(payload["outbox_id"]);
      if (!facts || facts.kind !== "review" || !reviewOutboxId || !facts.reviewOutboxIds.has(reviewOutboxId)) {
        return invalid();
      }
      const startedHead = strOrNull(payload["head"]);
      if (!startedHead) return invalid();
      const previousHead = facts.reviewHeadByOutbox.get(reviewOutboxId);
      if (previousHead !== undefined && previousHead !== startedHead) return invalid();
      facts.reviewHeadByOutbox.set(reviewOutboxId, startedHead);
      continue;
    }

    if (type === "worker.started") {
      // R28-02 (A1 #2): a start record without a matching original start_worker enqueue is corrupt
      // evidence (a process appeared that this Goal never commanded) — never silently ignored.
      const facts = taskId ? tasksById.get(taskId) : undefined;
      const outboxId = strOrNull(payload["outbox_id"]);
      if (!facts || !outboxId || !facts.startOutboxIds.has(outboxId)) return invalid();
      facts.hasStarted = true;
      facts.process = formatHandle(payload["handle"]);
      continue;
    }

    if (type === "worker.exited") {
      // R27-02 (A1 #2 / A2 #2): worker.exited is stop-decisive evidence. The C1 contract requires a
      // task_id and a worker_exit_reason enum member; an arbitrary non-empty string (or a missing
      // reason, or an exit for a task the stream never enqueued) is corrupt and fails closed.
      const reason = strOrNull(payload["reason"]);
      if (!taskId || !reason || !C1_WORKER_EXIT_REASONS.has(reason)) return invalid();
      const facts = tasksById.get(taskId);
      // R28-02 (A2 #2): the exit must bind to an ORIGINAL start_worker enqueue of this task by
      // (kind, task_id, outbox_id); a foreign or missing outbox_id is conflicting evidence.
      const exitOutboxId = strOrNull(payload["outbox_id"]);
      if (!facts || !exitOutboxId || !facts.startOutboxIds.has(exitOutboxId)) return invalid();
      facts.workerExitReason = reason;
      continue;
    }

    if (type === "review.passed") {
      // R28-02 (A1 #2 / A2 #2): a passed review is only cleanup evidence when its FULL C1 result
      // payload validated above AND it binds to an original run_review enqueue of this task.
      const facts = taskId ? tasksById.get(taskId) : undefined;
      const reviewOutboxId = strOrNull(payload["outbox_id"]);
      if (!facts || !reviewOutboxId || !facts.reviewOutboxIds.has(reviewOutboxId)) return invalid();
      const passedHead = strOrNull(payload["head"]);
      const boundHead = facts.reviewHeadByOutbox.get(reviewOutboxId);
      if (boundHead !== undefined && passedHead !== boundHead) return invalid();
      facts.reviewResult = "passed";
      continue;
    }

    if (type === "review.rejected") {
      // R27-02 (A1 #2 / A2 #2): a missing review outcome must NEVER be synthesized as checks_failed
      // (which would count the review as cleaned up); only the frozen C1 review_outcome enum counts.
      const outcome = strOrNull(payload["outcome"]);
      if (!taskId || !outcome || !C1_REVIEW_OUTCOMES.has(outcome)) return invalid();
      const facts = tasksById.get(taskId);
      // R28-02 (A2 #2): same (kind, task_id, outbox_id) binding as review.passed.
      const reviewOutboxId = strOrNull(payload["outbox_id"]);
      if (!facts || !reviewOutboxId || !facts.reviewOutboxIds.has(reviewOutboxId)) return invalid();
      const rejectedHead = strOrNull(payload["head"]);
      const boundRejectHead = facts.reviewHeadByOutbox.get(reviewOutboxId);
      if (boundRejectHead !== undefined && rejectedHead !== boundRejectHead) return invalid();
      facts.reviewResult = outcome;
      continue;
    }

    if (type === "outbox.dead") {
      const kind = strOrNull(payload["kind"]);
      if (kind === "stop_worker") {
        // R29-02 (A1 #2 / A2 #2): bind the dead letter to the ORIGINAL stop_worker command id.
        // Worker and review tasks both count. hasDeadStop yields stop_failed only while no later
        // bound terminal result (worker.exited / review.rejected|passed) has arrived; that later
        // result transitions the row to gone instead of failing the stream on the historic dead letter.
        const facts = taskId ? tasksById.get(taskId) : undefined;
        const deadOutboxId = strOrNull(payload["outbox_id"]);
        if (!facts || !deadOutboxId || !facts.stopOutboxIds.has(deadOutboxId)) return invalid();
        facts.hasDeadStop = true;
      }
      continue;
    }

    if (type === "goal.finished" && terminal === null) {
      // R28-02 (A2 #2): never synthesize a default outcome — the C1 schema validated above
      // guarantees a real enum member before a terminal verdict is derived.
      const outcome = strOrNull(payload["outcome"]);
      if (!outcome) return invalid();
      terminal = { state: "finished", detail: outcome };
      continue;
    }

    if (type === "goal.stopped" && terminal === null) {
      // R28-02 (A2 #2): never synthesize a default stop reason.
      const reason = strOrNull(payload["reason"]);
      if (!reason) return invalid();
      terminal = { state: "stopped", detail: reason };
    }
  }

  const rows: KillReportRow[] = taskOrder.map((id) => {
    const facts = tasksById.get(id)!;
    const workspace =
      facts.kind === "review"
        ? "-"
        : facts.workspace_ref
          ? `${facts.workspace_ref} (retained)`
          : "retained";
    return {
      task_id: facts.task_id,
      kind: facts.kind,
      workspace,
      process: facts.kind === "review" ? "-" : facts.process,
      state: deriveRowState(facts),
    };
  });

  const confirmed = terminal !== null && rows.every((r) => isRowConfirmed(r.state));
  return { goal_id: goalId, rows, terminal, confirmed };
}

// R22-05 (A2 #3): terminal-safe cell sanitization for the kill report. Mirrors the CLI adapter's
// stripTerminalControl ESC-sequence grammar (application layer must not import adapters), and also
// strips Unicode line/bidi controls and neutralizes `|` so event payloads cannot forge report lines.
const REPORT_ESC_SEQUENCE_RE = new RegExp(
  [
    "\\u001b\\][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)",
    "\\u001b[PX^_][^\\u001b]*\\u001b\\\\",
    "\\u001b\\[[0-?]*[ -/]*[@-~]",
    "\\u001b[@-Z\\\\-_]",
    "\\u009d[^\\u0007\\u009c]*(?:\\u0007|\\u009c)",
    "\\u009b[0-?]*[ -/]*[@-~]",
  ].join("|"),
  "g",
);

function sanitizeReportCell(input: string): string {
  const withoutEsc = input.replace(REPORT_ESC_SEQUENCE_RE, "");
  let out = "";
  for (let i = 0; i < withoutEsc.length; i += 1) {
    const code = withoutEsc.charCodeAt(i);
    const ch = withoutEsc[i]!;
    if (ch === "\n") {
      out += " ";
      continue;
    }
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      continue;
    }
    if (
      code === 0x2028 ||
      code === 0x2029 ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      continue;
    }
    out += ch === "|" ? "/" : ch;
  }
  return out;
}

export function formatKillReport(report: KillReport): string {
  const lines: string[] = [];
  if (report.rows.length === 0) {
    lines.push("no worker side effects recorded");
  } else {
    lines.push("task | kind | workspace | process | state");
    for (const r of report.rows) {
      lines.push(
        `${sanitizeReportCell(r.task_id)} | ${sanitizeReportCell(r.kind)} | ${sanitizeReportCell(r.workspace)} | ${sanitizeReportCell(r.process)} | ${sanitizeReportCell(r.state)}`,
      );
    }
  }
  const goalId = sanitizeReportCell(report.goal_id);
  if (report.terminal) {
    lines.push(
      `goal ${goalId} ${sanitizeReportCell(report.terminal.state)}(${sanitizeReportCell(report.terminal.detail)})`,
    );
  } else {
    lines.push(`goal ${goalId} non-terminal`);
  }
  return lines.join("\n");
}
