// Table of event types each write entry may accept. Design D-11.
import { EntryNotAllowed } from "../errors.js";

export type StoreEntry =
  | "createGoal"
  | "requestKill"
  | "appendCommandEvents"
  | "completeCommand"
  | "failCommand"
  | "withEmergencyTx"
  | "withGoalTx";

export type CommandKind = "start_worker" | "stop_worker" | "run_review";

const GOAL_TX = [
  "agent.turn.started",
  "agent.tool.called",
  "agent.tool.returned",
  "agent.decision",
  "agent.turn.failed",
  "policy.allowed",
  "policy.rejected",
  "task.created",
  "outbox.enqueued",
  "timer.fired",
  "budget.exhausted",
  "guard.escalated",
  "goal.finished",
  "goal.stopped",
] as const;

const MATRIX: Readonly<Record<string, readonly string[]>> = {
  createGoal: ["goal.received", "goal.stopped"],
  requestKill: ["operator.kill", "outbox.enqueued"],
  "appendCommandEvents:start_worker": ["worker.started", "worker.output", "worker.progress"],
  "completeCommand:start_worker": [
    "worker.output",
    "worker.exited",
    "task.evidence",
    "guard.escalated",
  ],
  "appendCommandEvents:run_review": ["review.started", "review.passed", "review.rejected"],
  "completeCommand:run_review": ["review.started", "review.passed", "review.rejected"],
  "appendCommandEvents:stop_worker": [],
  "completeCommand:stop_worker": ["worker.exited", "review.rejected"],
  failCommand: ["outbox.dead", "outbox.enqueued", "worker.exited"],
  withEmergencyTx: ["guard.escalated", "goal.stopped", "outbox.enqueued"],
  withGoalTx: GOAL_TX,
};

export function allowedTypes(entry: StoreEntry, kind?: CommandKind): readonly string[] {
  if (entry === "appendCommandEvents" || entry === "completeCommand") {
    if (kind === undefined) return [];
    return MATRIX[`${entry}:${kind}`] ?? [];
  }
  return MATRIX[entry] ?? [];
}

export function assertCommandEntry(
  entry: "appendCommandEvents" | "completeCommand",
  kind: CommandKind,
  drafts: readonly Record<string, unknown>[],
  goalId: string,
  outboxId: string,
): void {
  const allowed = allowedTypes(entry, kind);
  for (const draft of drafts) {
    const type = draft["type"];
    if (typeof type !== "string" || !allowed.includes(type)) {
      throw new EntryNotAllowed({ goal_id: goalId, outbox_id: outboxId });
    }
  }
}
