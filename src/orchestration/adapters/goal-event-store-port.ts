// C2 EventStore → C7 GoalEventStorePort (Q-C7-D-21 live bridge for composition roots).
import type { Abortable, EventStore, StoreSignal } from "../ports/event-store.js";
import type {
  CreateGoalInput,
  GoalEventStorePort,
  GoalDiagnosticsRecord,
  GoalViewRecord,
  StoreAuditRecord,
  StoreDeadlineOpts,
} from "../ports/goal-service-ports.js";
import { GoalServiceError } from "../ports/goal-service-ports.js";

export type EventStoreWithGoalQueries = EventStore & {
  serverNowMs?(): Promise<number> | number;
  getGoalDiagnostics?(goalId: string, opts?: Abortable): Promise<GoalDiagnosticsRecord | null>;
};

function abortOpts(opts?: StoreDeadlineOpts): Abortable {
  return opts?.signal === undefined ? {} : { signal: opts.signal };
}

export function createGoalEventStorePort(store: EventStoreWithGoalQueries): GoalEventStorePort {
  const publicGoal = (
    goal: Record<string, unknown>,
    received?: Record<string, unknown>,
  ): GoalViewRecord => {
    const eventPayload = received !== undefined && typeof received["payload"] === "object" && received["payload"] !== null
      ? received["payload"] as Record<string, unknown>
      : undefined;
    const allowed = [
      "tenant_id", "source", "external_ref", "related_goal_id", "objective", "size", "last_seq",
      "kill_requested", "projection_source", "created_at", "updated_at",
    ] as const;
    const id = typeof goal["id"] === "string" ? goal["id"] : typeof goal["goal_id"] === "string" ? goal["goal_id"] : undefined;
    const state = goal["state"];
    const outcome = goal["outcome"];
    const stopReason = goal["stop_reason"];
    const target = goal["target"] ?? eventPayload?.["target"];
    const budget = goal["budget"] ?? eventPayload?.["budget"];
    if (
      id === undefined || typeof state !== "string" ||
      (outcome !== null && typeof outcome !== "string") ||
      (stopReason !== null && typeof stopReason !== "string") ||
      target === undefined || budget === undefined || goal["spent"] === undefined
    ) throw new GoalServiceError("not_ready", "Goal view unavailable");
    const result: GoalViewRecord = { id, state, outcome, stop_reason: stopReason, target, budget, spent: goal["spent"] };
    for (const key of allowed) if (goal[key] !== undefined) result[key] = goal[key];
    return result;
  };
  const receivedEvent = (events: readonly Record<string, unknown>[]) =>
    events.find((event) => event["type"] === "goal.received");

  return {
    async findGoalByExternalRef(source, externalRef, opts) {
      if (typeof store.findGoalByExternalRef === "function") {
        const found = await store.findGoalByExternalRef(source, externalRef, abortOpts(opts));
        return found === null ? null : { goal: publicGoal(found.goal), request_hash: found.request_hash };
      }
      return null;
    },
    async countActiveGoals(opts) {
      if (typeof store.countActiveGoals === "function") return store.countActiveGoals(abortOpts(opts));
      return 0;
    },
    async createGoal(input, opts) {
      const result = await store.createGoal(
        {
          draft: input.draft as unknown as Record<string, unknown>,
          artifacts: input.artifacts,
          ...(input.audit !== undefined ? { audit: { ...input.audit } } : {}),
          ...(input.stopped_draft !== undefined ? { stopped_draft: input.stopped_draft as unknown as Record<string, unknown> } : {}),
        },
        { max_active: opts.max_active },
        abortOpts(opts),
      );
      return {
        created: result.created,
        goal: publicGoal(result.goal, receivedEvent(result.events)),
        events: [...result.events],
      };
    },
    async getGoal(goalId, signal) {
      const goal = await store.getGoal(goalId, signal === undefined ? {} : { signal: signal as StoreSignal });
      return goal === null ? null : publicGoal(goal);
    },
    async getGoalDiagnostics(goalId, signal) {
      if (typeof store.getGoalDiagnostics !== "function") throw new GoalServiceError("not_ready");
      return store.getGoalDiagnostics(goalId, signal === undefined ? {} : { signal: signal as StoreSignal });
    },
    async readEvents(goalId, afterSeq, limit, signal) {
      const rows = await store.readEvents(goalId, afterSeq, limit, signal === undefined ? {} : { signal: signal as StoreSignal });
      return [...rows];
    },
    async serverNowMs(_signal) {
      if (typeof store.serverNowMs === "function") {
        const value = await Promise.resolve(store.serverNowMs());
        return typeof value === "number" ? value : Date.now();
      }
      return Date.now();
    },
    async requestKill(target, actor, killId, opts) {
      const { onRegistered } = opts;
      return store.requestKill(
        target,
        actor,
        killId,
        { request_id: opts.request_id, audit: { ...opts.audit } },
        { ...abortOpts(opts), ...(onRegistered !== undefined ? { onRegistered } : {}) },
      );
    },
    async resumeKill(killId) {
      return store.resumeKill(killId);
    },
    async recordOperatorAction(entry: StoreAuditRecord & StoreDeadlineOpts) {
      await store.recordOperatorAction({ ...entry }, abortOpts(entry));
    },
  };
}
