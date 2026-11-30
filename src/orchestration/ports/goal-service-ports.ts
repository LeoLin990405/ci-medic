// Port interfaces for Orchestration application layer (GoalService).
// Leaf module: zero imports from adapters, application, or infra.

export type ActorRole = "viewer" | "operator" | "admin";

export type FlagMap = Readonly<{
  "worker.real": boolean;
  "sandbox.container": boolean;
  "review.llm": boolean;
  "trigger.github": boolean;
  "workflow.large": boolean;
  "telemetry.otlp": boolean;
}>;

export interface BudgetValue {
  max_tokens: number;
  max_agent_turns: number;
  max_worker_runs: number;
  max_wall_clock_s: number;
}

export interface LimitsSnapshot {
  worker_timeout_ms: number;
  review_timeout_ms: number;
  turn_timeout_ms: number;
  max_plan_steps: number;
  max_rejections_per_phase: number;
  max_turn_failures_per_phase: number;
  max_retry_per_step: number;
  max_replan: number;
  max_aborts_per_phase: number;
  turn_token_reserve: number;
  guard_repeat_tool_n: number;
  guard_phase_reentry_n: number;
  guard_no_progress_turns: number;
  guard_silent_s: number;
  guard_causation_depth_max: number;
  guard_events_per_minute_max: number;
  guard_delivery_max: number;
  guard_output_bytes_max: number;
}

export type GoalViewRecord = Record<string, unknown>;
export type EventEnvelopeRecord = Record<string, unknown>;

export interface EventDraft {
  type: string;
  v: number;
  actor: string;
  causation_id: string | null;
  idem_key: string;
  payload: Record<string, unknown>;
}

export interface StoreAuditRecord {
  role: ActorRole;
  action: string;
  target: string;
  request_id: string;
  kill_id?: string;
}

export interface CreateGoalInput {
  draft: EventDraft;
  artifacts: Array<{ kind: "ci_log" | "worker_output"; sha256: string }>;
  audit?: StoreAuditRecord;
  stopped_draft?: EventDraft;
}

export interface CreateGoalResult {
  created: boolean;
  goal: GoalViewRecord;
  events: EventEnvelopeRecord[];
}

export interface StoreDeadlineOpts {
  deadline_ms?: number;
  signal?: AbortSignal;
}

export interface GoalDiagnosticsRecord {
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

export interface GoalEventStorePort {
  findGoalByExternalRef(
    source: "api" | "github",
    externalRef: string,
    opts?: StoreDeadlineOpts,
  ): Promise<{ goal: GoalViewRecord; request_hash: string } | null>;

  countActiveGoals(opts?: StoreDeadlineOpts): Promise<number>;

  createGoal(
    input: CreateGoalInput,
    opts: { max_active: number; deadline_ms?: number; signal?: AbortSignal },
  ): Promise<CreateGoalResult>;

  getGoal(goalId: string, signal?: AbortSignal): Promise<GoalViewRecord | null>;

  getGoalDiagnostics?(goalId: string, signal?: AbortSignal): Promise<GoalDiagnosticsRecord | null>;

  readEvents(
    goalId: string,
    afterSeq: number,
    limit: number,
    signal?: AbortSignal,
  ): Promise<EventEnvelopeRecord[]>;

  /** Authoritative database wall-clock time in epoch milliseconds (C7-API-09 / Q-C7-DB-CLOCK). */
  serverNowMs?(signal?: AbortSignal): Promise<number> | number;

  requestKill(
    target: string,
    actor: string,
    killId: string,
    opts: {
      request_id: string;
      audit: StoreAuditRecord;
      budget_ms?: number;
      deadline_ms?: number;
      signal?: AbortSignal;
      onRegistered?: (killId: string, goalIds: readonly string[]) => void;
    },
  ): Promise<{ goal_ids: string[] }>;

  resumeKill(killId: string): Promise<{ goal_ids: string[] }>;

  recordOperatorAction(entry: StoreAuditRecord & StoreDeadlineOpts): Promise<void>;
}

export interface ArtifactBlobStorePort {
  putBlob(bytes: Uint8Array | string, opts?: StoreDeadlineOpts): Promise<{ sha256: string; bytes: number }>;
  getArtifact(goalId: string, sha256: string): Promise<string | null>;
}

export interface FixtureFileFact {
  path?: string;
  realpath?: string | null;
  isSymlink?: boolean;
  isFile?: boolean;
  text?: string;
}

export interface FixtureFsFacts {
  repoRoot: string;
  fixturesRoot: string;
  fixturesRootConfigured?: string;
  manifest?: FixtureFileFact;
  refs?: FixtureFileFact[] | Record<string, FixtureFileFact>;
}

export interface LoadedFixtureInfo {
  manifestBytes: string;
  lockEntry: {
    manifest_sha256?: string;
    scenarios?: Array<{ id?: string; base_commit?: string }>;
  };
  fsFacts: FixtureFsFacts;
}

export interface TrustedFixtureLoaderPort {
  loadForTarget(fixtureName: string): LoadedFixtureInfo | null;
}

export type ServiceErrorCode =
  | "bad_input"
  | "not_found"
  | "idempotency_conflict"
  | "too_many_active_goals"
  | "not_ready";

export class GoalServiceError extends Error {
  readonly code: ServiceErrorCode;
  readonly path: string | undefined;
  readonly killId: string | undefined;

  constructor(code: ServiceErrorCode, message?: string, opts?: { path?: string; killId?: string }) {
    super(message ?? code);
    this.name = "GoalServiceError";
    this.code = code;
    this.path = opts?.path;
    this.killId = opts?.killId;
  }
}
