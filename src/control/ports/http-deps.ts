// Port interfaces and error types for the HTTP control plane adapter.
// Leaf module: imports only shared-kernel types, never adapters, application, or infra.

export type Role = "viewer" | "operator" | "admin";
export type MinRole = "none" | Role;
export type WriteConfinementKind = "seatbelt" | "bwrap" | "none";

export type ApiErrorCode =
  | "bad_input"
  | "unauthenticated"
  | "forbidden"
  | "not_found"
  | "idempotency_conflict"
  | "too_many_active_goals"
  | "not_ready"
  | "internal";

export interface ControlLogger {
  debug(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
  child(bindings: unknown): ControlLogger;
}

export interface ControlSpan {
  setAttr(key: string, value: unknown): void;
  recordError(error: unknown): void;
  end(): void;
}

export interface ControlTelemetry {
  startSpan(name: string, attrs?: unknown, parent?: unknown): ControlSpan;
  counter(name: string, labels?: unknown): { inc(n?: number): void };
  histogram(name: string, labels?: unknown): { observe(v: number): void };
}

export const READINESS_CHECK_NAMES = [
  "db",
  "migrations",
  "events_append_only",
  "agent_runtime",
  "flags_preconditions",
  "sandbox",
  "sandbox_topology",
  "scheduler",
] as const;

export type ReadinessCheckName = (typeof READINESS_CHECK_NAMES)[number];

export type ReadinessChecks = Record<ReadinessCheckName, () => Promise<boolean>>;

export interface AuditEntry {
  role: Role;
  action: string;
  target: string;
  request_id: string;
  kill_id?: string;
}

export interface AuditSink {
  recordOperatorAction(entry: AuditEntry): Promise<void>;
}

export interface ControlGoalService {
  submitGoal(input: {
    idempotencyKey: string;
    rawBody: unknown;
    actorRole: Role;
    requestId: string;
    deadlineMs?: number;
    signal?: AbortSignal;
  }): Promise<{ created: boolean; goal: Record<string, unknown> }>;

  getGoal(goalId: string, signal?: AbortSignal): Promise<Record<string, unknown> | null>;

  /** Optional additive read capability; implementations without it fail closed at the HTTP route. */
  getGoalDiagnostics?(goalId: string, signal?: AbortSignal): Promise<unknown | null>;

  getGoalEvents(
    goalId: string,
    opts: { after: number; limit: number },
    signal?: AbortSignal,
  ): Promise<{ events: Record<string, unknown>[]; next_after: number | null; server_now_ms?: number } | null>;

  killGoal(input: {
    goalId: string;
    idempotencyKey: string;
    actorRole: Role;
    requestId: string;
    deadlineMs?: number;
    signal?: AbortSignal;
  }): Promise<{ kill_id: string }>;

  killAll(input: {
    idempotencyKey: string;
    actorRole: Role;
    requestId: string;
    budgetMs: number;
    deadlineMs?: number;
    signal?: AbortSignal;
    onRegistered?: (killId: string, goalIds: readonly string[]) => void;
  }): Promise<{ kill_id: string; goal_ids: string[] }>;
}

export interface ControlTraceService {
  getTrace(
    input: {
      goalId: string;
      expectHead?: string;
      expectSeq?: number;
      actorRole: Role;
      requestId: string;
    },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown> | null>;
}

export class HttpControlError extends Error {
  readonly code: ApiErrorCode;
  readonly fieldPath: string | undefined;
  readonly killId: string | undefined;

  constructor(code: ApiErrorCode, message?: string, opts?: { path?: string; killId?: string }) {
    super(message ?? code);
    this.name = "HttpControlError";
    this.code = code;
    this.fieldPath = opts?.path;
    this.killId = opts?.killId;
  }
}
