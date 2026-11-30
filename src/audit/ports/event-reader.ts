/** Audit-side structural store reader. Matches `Pick<EventStore, "readEvents" | "readSnapshot" | "getGoal">` without importing `orchestration`. */
export interface EventReader {
  readEvents(
    goal_id: string,
    after_seq: number,
    limit: number,
    opts?: { readonly signal?: { readonly aborted: boolean } },
  ): Promise<readonly Record<string, unknown>[]>;
  readSnapshot(
    goal_id: string,
    opts?: { readonly signal?: { readonly aborted: boolean } },
  ): Promise<{ readonly events: readonly Record<string, unknown>[]; readonly head: { readonly last_seq: number; readonly last_hash: string } } | null>;
  getGoal(
    goal_id: string,
    opts?: { readonly signal?: { readonly aborted: boolean } },
  ): Promise<Record<string, unknown> | null>;
}

// Port interfaces for the Audit bounded context (C7-TRC-01).
// Ports are leaf modules: no imports from application or adapters.

export type AuditActorRole = "viewer" | "operator" | "admin";

export interface DatabaseHead {
  readonly last_seq: number;
  readonly last_hash: string;
}

export interface TraceSnapshot {
  readonly events: ReadonlyArray<Record<string, unknown>>;
  readonly head: DatabaseHead;
}

export interface TraceAuditRecord {
  readonly role: AuditActorRole;
  readonly action: "trace_export";
  readonly target: string;
  readonly request_id: string;
}

export interface EventReaderPort {
  getGoal(goalId: string, signal?: AbortSignal): Promise<{ readonly id: string } | null>;
  readSnapshot(goalId: string, signal?: AbortSignal): Promise<TraceSnapshot | null>;
  recordOperatorAction(record: TraceAuditRecord): Promise<void>;
}

export interface AuditClock {
  now(): string;
}

export class TraceServiceError extends Error {
  readonly code: "not_ready" | "bad_input" | "not_found";
  readonly fieldPath: string | undefined;

  constructor(code: "not_ready" | "bad_input" | "not_found", message?: string, fieldPath?: string) {
    super(message ?? code);
    this.name = "TraceServiceError";
    this.code = code;
    this.fieldPath = fieldPath;
  }
}
