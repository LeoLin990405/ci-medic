// Audit TraceService application use-case (C7-TRC-01a/b, D-6, D-9).
import {
  TraceServiceError,
  type AuditActorRole,
  type AuditClock,
  type EventReaderPort,
} from "../ports/event-reader.js";
import { verifyEventsChain, type ExpectAnchor } from "../domain/verify.js";

export interface TraceServiceDeps {
  readonly reader: EventReaderPort;
  readonly clock: AuditClock;
}

export interface GetTraceInput {
  readonly goalId: string;
  readonly expectHead?: string;
  readonly expectSeq?: number;
  readonly actorRole: AuditActorRole;
  readonly requestId: string;
}

export interface TraceService {
  getTrace(input: GetTraceInput, signal?: AbortSignal): Promise<Record<string, unknown> | null>;
}

export function createTraceService(deps: TraceServiceDeps): TraceService {
  return {
    async getTrace(input: GetTraceInput, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
      const goal = await deps.reader.getGoal(input.goalId, signal);
      if (!goal) return null;

      const snapshot = await deps.reader.readSnapshot(input.goalId, signal);
      if (!snapshot) return null;

      let anchor: ExpectAnchor | undefined;
      if (input.expectHead !== undefined || input.expectSeq !== undefined) {
        anchor = {
          ...(input.expectHead !== undefined ? { hash: input.expectHead } : {}),
          ...(input.expectSeq !== undefined ? { seq: input.expectSeq } : {}),
        };
      }

      const verify = verifyEventsChain(input.goalId, snapshot.events, {
        dbHead: snapshot.head,
        ...(anchor ? { anchor } : {}),
      });

      // C7-TRC-01b: audit write MUST succeed before trace data is released;
      // failure returns 503 (not_ready) and withholds all trace fields.
      try {
        await deps.reader.recordOperatorAction({
          role: input.actorRole,
          action: "trace_export",
          target: input.goalId,
          request_id: input.requestId,
        });
      } catch {
        throw new TraceServiceError("not_ready", "trace audit unavailable");
      }

      return {
        goal_id: input.goalId,
        generated_at: deps.clock.now(),
        chain: {
          ok: verify.ok,
          length: snapshot.events.length,
          head: snapshot.head.last_hash,
          head_seq: snapshot.head.last_seq,
          first_bad_seq: verify.first_bad_seq,
          reason: verify.reason,
          expected_head: input.expectHead ?? null,
        },
        events: snapshot.events,
      };
    },
  };
}
