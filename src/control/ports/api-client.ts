// Port interface and error types for the CLI -> HTTP control plane client (C7-CLI-01..05).
// Leaf port module: no imports from application or adapters.

export interface SubmitGoalApiInput {
  readonly idempotencyKey: string;
  readonly body: Record<string, unknown>;
}

export interface SubmitGoalApiResult {
  readonly created: boolean;
  readonly goal: Record<string, unknown>;
}

export interface GoalEventsApiPage {
  readonly events: ReadonlyArray<Record<string, unknown>>;
  readonly next_after: number | null;
  readonly has_more?: boolean;
  readonly server_now_ms?: number;
  readonly instance_id?: string;
}

export interface GoalDiagnosticsApiView {
  readonly goal_id: string;
  readonly state: string;
  readonly lease: null | { readonly epoch: number; readonly expires_at: string; readonly expired: boolean };
  readonly outbox: {
    readonly items: ReadonlyArray<{ readonly id: string; readonly kind: string; readonly state: "pending" | "running"; readonly attempts: number }>;
    readonly truncated: boolean;
  };
  readonly timers: {
    readonly items: ReadonlyArray<{ readonly purpose: string; readonly generation: number; readonly due_at: string }>;
    readonly truncated: boolean;
  };
}

export interface KillGoalApiResult {
  readonly accepted: true;
  readonly request_id: string;
  readonly kill_id: string;
  readonly instance_id?: string;
}

export interface KillAllApiResult {
  readonly accepted: true;
  readonly request_id: string;
  readonly kill_id: string;
  readonly goal_ids: string[];
  readonly instance_id?: string;
}

export interface KillRequestOptions {
  readonly expectInstanceId?: string;
}

export interface ReadRequestOptions {
  readonly expectInstanceId?: string;
}

export interface GetTraceApiOptions {
  readonly expectHead?: string;
  readonly expectSeq?: number;
}

export interface ApiClient {
  submitGoal(input: SubmitGoalApiInput, token: string, signal?: AbortSignal): Promise<SubmitGoalApiResult>;
  getGoal(
    goalId: string,
    token: string,
    signal?: AbortSignal,
    opts?: ReadRequestOptions,
  ): Promise<Record<string, unknown>>;
  getGoalDiagnostics(goalId: string, token: string, signal?: AbortSignal): Promise<GoalDiagnosticsApiView>;
  getGoalEvents(
    goalId: string,
    opts: {
      readonly after: number;
      readonly limit: number;
      readonly signal?: AbortSignal;
      readonly expectInstanceId?: string;
    },
    token: string,
  ): Promise<GoalEventsApiPage>;
  killGoal(
    goalId: string,
    idempotencyKey: string,
    token: string,
    signal?: AbortSignal,
    opts?: KillRequestOptions,
  ): Promise<KillGoalApiResult>;
  killAll(
    idempotencyKey: string,
    token: string,
    signal?: AbortSignal,
    opts?: KillRequestOptions,
  ): Promise<KillAllApiResult>;
  getTrace(goalId: string, opts: GetTraceApiOptions, token: string): Promise<Record<string, unknown>>;
  /** Non-mutating backend identity probe (`GET /healthz` -> `x-cimedic-instance-id`). Returns string id, null if 200 without id, or undefined if probe unavailable. */
  probeInstanceId?(signal?: AbortSignal): Promise<string | null | undefined>;
}

export class ApiAbortedError extends Error {
  constructor(message = "api request aborted") {
    super(message);
    this.name = "ApiAbortedError";
  }
}

export class ApiHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | null;
  readonly killId: string | undefined;
  // R26-02 (A1 #2 / A2 #4): the response `x-cimedic-instance-id` header, captured even on non-ok
  // responses so callers can verify a backend refusal receipt (vs. a foreign/proxy error) before acting.
  readonly instanceId: string | undefined;

  constructor(
    status: number,
    code: string,
    message: string,
    requestId: string | null,
    killId?: string,
    instanceId?: string,
  ) {
    super(message);
    this.name = "ApiHttpError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.killId = killId;
    this.instanceId = instanceId;
  }
}

export class ApiUnreachableError extends Error {
  constructor(message = "api unreachable") {
    super(message);
    this.name = "ApiUnreachableError";
  }
}

/** A 2xx body that is not strict JSON, including a duplicate object key. Callers map this to exit 2. */
export class ApiMalformedJsonError extends Error {
  constructor(message = "malformed JSON response") {
    super(message);
    this.name = "ApiMalformedJsonError";
  }
}
