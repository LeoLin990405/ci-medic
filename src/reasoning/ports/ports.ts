// Reasoning hexagon ports: GoalView, TurnIndexReader, PromptStore, LLMProvider,
// plus structural infrastructure interfaces compatible with C1 infra adapters.

import type {
  DecisionToolName,
  GoalState,
  PlanStep,
  TaskRole,
  TaskState,
  UntrustedSource,
} from "./contracts.js";

export class StoreUnavailableError extends Error {
  readonly code = "store_unavailable";
  constructor(message = "store_unavailable") {
    super(message);
    this.name = "StoreUnavailable";
  }
}

export class ArtifactCorruptError extends Error {
  readonly code = "artifact_corrupt";
  constructor(message = "artifact_corrupt") {
    super(message);
    this.name = "ArtifactCorrupt";
  }
}

export class ReasoningAbortError extends Error {
  readonly code = "aborted";
  constructor(message = "aborted") {
    super(message);
    this.name = "AbortError";
  }
}

export interface SecretProviderSnapshot {
  readonly values: readonly string[];
  get(name: string): string | undefined;
}

export interface SecretProvider {
  get(name: string): string | undefined | Promise<string | undefined>;
  allValues(): string[] | Promise<string[]>;
  /**
   * When true, credentials may rotate after an async allValues() sample.
   * Final delivery then requires synchronous snapshotSync() or a synchronous concrete version.
   * Omitted or false keeps a fixed async provider deliverable.
   */
  readonly rotatable?: boolean;
  /** Optional synchronous version/epoch that changes on any credential or secret-set mutation. */
  version?: string | number;
  epoch?: string | number;
  getVersion?(): string | number;
  /** Optional synchronous snapshot accessor covering both active credentials and known secrets. */
  snapshotSync?(): SecretProviderSnapshot;
}

export interface Logger {
  debug(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
  child(bindings: unknown): Logger;
  flush(): Promise<void>;
}

export interface Span {
  setAttr(key: string, value: unknown): void;
  recordError(error: unknown): void;
  end(): void;
}

export interface Telemetry {
  startSpan(name: string, attrs?: unknown, parent?: unknown): Span;
  counter(name: string, labels?: unknown): { inc(n?: number): void };
  histogram(name: string, labels?: unknown): { observe(v: number): void };
  flush(): Promise<void>;
}

export interface MonotonicClock {
  now(): number;
  sleep?(ms: number): Promise<void>;
}

export interface BudgetLimits {
  max_tokens: number;
  max_agent_turns: number;
  max_worker_runs: number;
  max_wall_clock_s: number;
}

export interface BudgetSpent {
  tokens: number;
  agent_turns: number;
  worker_runs: number;
  wall_clock_s: number;
}

export interface GoalSnapshot {
  goal_id: string;
  tenant_id: string;
  fixture: string;
  scenario: string | null;
  origin: "fixture" | "external";
  state: GoalState;
  objective: string;
  allowed_scope: string[];
  evidence: string[];
  budget: BudgetLimits;
  spent: BudgetSpent;
  plan?: PlanStep[];
}

export interface TaskSummary {
  task_id: string;
  role: TaskRole;
  step_id: string | null;
  state: TaskState;
  failure: string | null;
  /** Present on port results so callers can verify ownership before rendering. */
  tenant_id?: string;
  goal_id?: string;
}

export interface ReviewCheckResult {
  id: string;
  ok: boolean;
  detail: string;
}

export interface TaskResult {
  task_id: string;
  role: TaskRole;
  step_id: string | null;
  state: TaskState;
  failure: string | null;
  exit_reason?: string | null;
  summary?: string | null;
  changed_files?: string[];
  diff_artifact?: string | null;
  argv_artifact?: string | null;
  worker_output_artifacts?: string[];
  review_outcome?: string | null;
  review_checks?: ReviewCheckResult[];
  /** Present on port results so callers can verify ownership before rendering. */
  tenant_id?: string;
  goal_id?: string;
}

export interface PointerContent {
  source: UntrustedSource;
  lines: string[];
  /** Structured identity kept beside the bytes until ownership validation finishes. */
  tenant_id?: string;
  goal_id?: string;
  event_id?: string;
  artifact_id?: string;
  /** R53-01: content hash a compliant C2 store attaches beside artifact_id for pointer verification. */
  sha256?: string;
}

/**
 * Canonical C1 event envelope (C1-CON-03 / contracts/events/envelope.v1.schema.json). A compliant
 * C2 store returns rows in exactly this shape: required `id`, `idem_key`, `payload_sha256`,
 * `prev_hash`, `hash`, nullable `task_id`/`causation_id`, and NO legacy `event_id` (R56-01).
 */
export interface C1EventEnvelope {
  id: string;
  tenant_id: string;
  goal_id: string;
  goal_seq: number;
  ts: string;
  type: string;
  v: number;
  actor: string;
  task_id: string | null;
  causation_id: string | null;
  idem_key: string;
  payload_sha256: string;
  payload: Record<string, unknown>;
  prev_hash: string;
  hash: string;
}

/**
 * C5's internal normalized envelope. `event_id` is the legacy alias the reasoning consumers read;
 * store-view derives it ONCE at the adapter boundary from the canonical C1 `id` (R56-01/02) and
 * projects the canonical `id` back on `event:` reads. `id`/`idem_key`/`payload_sha256` are optional
 * here so legacy-compatible rows (event_id only) still normalize.
 */
export interface EventEnvelope {
  event_id: string;
  /** Canonical C1 envelope identity (C1-CON-03); primary identity when present (R56-02). */
  id?: string;
  tenant_id: string;
  goal_id: string;
  goal_seq: number;
  ts: string;
  type: string;
  v: number;
  actor: string;
  task_id?: string | null;
  causation_id?: string | null;
  /** C1 idempotency key, preserved on the `event:` projection (R55-03). */
  idem_key?: string;
  /** C1 payload digest, preserved on the `event:` projection (R55-03). */
  payload_sha256?: string;
  payload: Record<string, unknown>;
  prev_hash?: string;
  hash?: string;
}

/**
 * A row a C2 EventStore read method may return: the canonical C1 envelope directly, or a
 * legacy-compatible C5 envelope. The C2 read port accepts the canonical shape with zero casts
 * (R56-01); store-view normalizes either form once at the boundary.
 */
export type EventStoreRow = C1EventEnvelope | EventEnvelope;

export interface GoalView {
  getGoal(goal_id: string, signal: AbortSignal): Promise<GoalSnapshot>;
  listTasks(goal_id: string, signal: AbortSignal): Promise<TaskSummary[]>;
  getTaskResult(goal_id: string, task_id: string, signal: AbortSignal): Promise<TaskResult | null>;
  readPointer(goal_id: string, pointer: string, signal: AbortSignal): Promise<PointerContent | null>;
  readEvent(goal_id: string, seq: number, signal: AbortSignal): Promise<EventEnvelope | null>;
  listEvents(goal_id: string, signal: AbortSignal): Promise<EventEnvelope[]>;
}

export interface TurnIndexReader {
  countTurnsStartedBefore(
    goal_id: string,
    phase: GoalState,
    turn_id: string,
    signal: AbortSignal,
  ): Promise<number>;
  targetOf(
    goal_id: string,
    signal: AbortSignal,
  ): Promise<{ origin?: "fixture" | "external"; fixture: string; scenario: string | null }>;
}

export interface PromptResource {
  prompt_version: string;
  system_template: string;
  tool_descriptions: Record<string, string>;
}

export interface PromptStore {
  load(): Promise<PromptResource>;
}

export interface TrustedLockReader {
  resolveScenarioScript(
    fixture: string,
    scenario: string,
  ): Promise<{ scriptPath: string; manifestSha256: string } | null>;
  listTrustedScenarios(): Promise<
    Array<{ fixture: string; scenario: string; manifestPath: string; expectedSha256: string; scriptPath: string | null }>
  >;
}

export interface LLMToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LLMToolCallBlock {
  type: "tool_call";
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface LLMTextBlock {
  type: "text";
  text: string;
}

export type LLMMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; content: Array<LLMTextBlock | LLMToolCallBlock> }
  | { role: "tool_result"; tool_call_id: string; tool_name: string; content: string; is_error: boolean };

export interface LLMRequestPayload {
  model: string;
  system: string;
  messages: LLMMessage[];
  tools: LLMToolSpec[];
  tool_choice: "auto";
  max_tokens: number;
}

export type LLMErrorKind =
  | "http_429"
  | "http_5xx"
  | "http_auth"
  | "http_other_4xx"
  | "pre_send_connection"
  | "pre_send_deadline"
  | "circuit_open"
  | "clock_error"
  | "script_exhausted"
  | "unknown_outcome"
  | "aborted"
  | "payload_mismatch"
  | "invalid_usage"
  | "credential_missing"
  | "secret_guard_failed";

export type PreWriteAuthorization =
  | { ok: true }
  | {
      ok: false;
      reason:
        | "aborted"
        | "pre_send_deadline"
        | "circuit_open"
        | "clock_error"
        | "credential_missing"
        | "secret_guard_failed";
    };

export type PreWriteVerifyResult =
  | { ok: true }
  | {
      ok: false;
      reason: "aborted" | "pre_send_deadline" | "credential_missing" | "secret_guard_failed";
    };

export interface PreWriteWireContext {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyText: string | undefined;
}

export interface PreWriteGate {
  /** Non-committing pre-connect check (abort, clock/deadline, breaker open). */
  preCheck(): PreWriteAuthorization;
  /**
   * Final async/sync credential-version & outbound wire secret verification gate (R16-03 /
   * Auditor 1 #3) invoked AFTER TCP/TLS handshake completes and BEFORE `authorizeWrite()` /
   * socket flush. Rejecting aborts the socket with 0 HTTP request bytes written.
   */
  verifyBeforeWrite?(ctx: PreWriteWireContext): Promise<PreWriteVerifyResult>;
  /**
   * Atomic committing send gate invoked immediately before writing request bytes onto a ready
   * socket (or invoking a test custom fetch). Claims the breaker slot and records send accounting
   * ONLY when returning `{ ok: true }`.
   */
  authorizeWrite(): PreWriteAuthorization;
  /**
   * R34-02 (A1 #2 + A2 #2): Synchronous credential/version re-confirmation invoked by the provider
   * immediately AFTER its final commit-clock sample (the last `clock.now()` before `req.end()`), with
   * ZERO clock reads between it and the first wire byte. Closes the window where a credential revoked
   * inside that final clock sample would still be flushed because only abort/deadline were re-checked.
   * Rejecting aborts the socket with 0 HTTP bytes and triggers `onAbortBeforeFlush` rollback.
   */
  confirmCredentialAtCommit?(): PreWriteAuthorization;
  /**
   * R19-03 (Auditor 1 Imp #2): Invoked when transport aborts BEFORE flushing the first HTTP byte
   * (e.g. finalCommitCheck clock/deadline/abort failure after authorizeWrite), allowing atomic
   * rollback of unsent wire accounting and half-open probe slots.
   */
  onAbortBeforeFlush?(): void;
}

export interface LLMResponseOutcome {
  ok: true;
  text: string;
  tool_calls: Array<{ id: string; name: string; raw_arguments: unknown }>;
  usage: { input_tokens: number; output_tokens: number };
  usage_present?: boolean;
  cost_total?: number;
  /** R24-04: True when `cost_total` (including explicit `$0`) was computed with explicit rates for every incurred token bucket. */
  cost_known?: boolean;
  http_status?: number;
  stop_reason: "stop" | "tool_use" | "length";
}

export interface LLMErrorOutcome {
  ok: false;
  error_kind: LLMErrorKind;
  http_status?: number;
  usage?: { input_tokens: number; output_tokens: number };
  cost_total?: number;
  retry_after_ms?: number;
  timed_out?: boolean;
  /** R12-04: True when the error occurred AFTER the attempt crossed the send boundary. */
  wire_sent?: boolean;
}

export type LLMStreamResult = LLMResponseOutcome | LLMErrorOutcome;

export interface LLMCountResult {
  ok: true;
  input_tokens: number;
  counted_payload_hash?: string;
}

export interface LLMCountError {
  ok: false;
  error_kind: Exclude<LLMErrorKind, "payload_mismatch">;
  http_status?: number;
  timed_out?: boolean;
}

export interface LLMProviderMeta {
  providerId: string;
  hostKey: string;
  model: string;
  maxOutputTokens: number;
  marginPct: number;
  marginAbs: number;
  guardTokens: number;
  countTimeoutMs: number;
  attemptTimeoutMs: number;
  requiresApiKey: boolean;
  secretName?: string;
  countsLocally?: boolean;
}

export interface LLMCallOptions {
  apiKey?: string;
  secrets?: SecretProvider;
  signal: AbortSignal;
  timeoutMs: number;
  clock?: MonotonicClock;
  deadlineAtMs?: number;
  latestSendAtMs?: number;
  /**
   * R49-03: latest legal transport write in the host `performance.now()` domain.
   * First send is `effectiveTurnDeadlineMs - 1000`; a retry is `effectiveTurnDeadlineMs - 5000`.
   * Checked after the final synchronous secret read and before any socket write.
   */
  latestSendHostDeadlineMs?: number;
  /**
   * R50-01: live reader for the host-domain send cutoff. Prefer this over a copied
   * `latestSendHostDeadlineMs` so authorizeWrite / credential rechecks that tighten the
   * effective deadline are visible at the final write check.
   */
  getLatestSendHostDeadlineMs?: () => number | undefined;
  expectedCountPayloadHash?: string;
  useDeferredSendGate?: () => PreWriteGate;
  onMeta?: (meta: LLMProviderMeta) => void;
  /**
   * R23-02: Invoked synchronously by wire-verified providers at the exact moment a terminal
   * SSE frame seals valid token usage, before caller abort freezes further sealing.
   */
  onVerifiedTerminalUsageSealed?: (usage: { input_tokens: number; output_tokens: number }) => void;
}

export interface LLMProvider {
  readonly providerId: string;
  readonly hostKey: string;
  readonly model: string;
  readonly maxOutputTokens: number;
  readonly marginPct: number;
  readonly marginAbs: number;
  readonly guardTokens: number;
  readonly countTimeoutMs: number;
  readonly attemptTimeoutMs: number;
  readonly requiresApiKey: boolean;
  readonly secretName?: string;
  readonly countsLocally?: boolean;
  readonly supportsDeferredSendGate?: boolean;
  countInputTokens(
    payload: Omit<LLMRequestPayload, "max_tokens">,
    opts: LLMCallOptions | AbortSignal,
  ): Promise<LLMCountResult | LLMCountError>;
  stream(
    payload: LLMRequestPayload,
    opts: LLMCallOptions | AbortSignal,
  ): Promise<LLMStreamResult>;
}

/** C2 EventStore subset required by store-view (read-only). */
export interface EventStorePort {
  /**
   * Optional tenant binding. A frozen C2 EventStore may implement only `readSnapshot` and
   * `readEvents`. `store-view` then uses the tenant supplied to `createStoreGoalView` /
   * `createStoreTurnIndex`, passes that `tenant_id` in query options, and still verifies
   * `(tenant_id, goal_id)` on every returned row. A non-empty `bound_tenant_id` that does
   * not match the composition tenant is rejected before any query. The binding is snapshotted
   * at creation, so a later mutation cannot bless a foreign port.
   */
  readonly bound_tenant_id?: string;
  listByGoal?(
    tenant_id: string,
    goal_id: string,
    opts?: { signal?: AbortSignal },
  ): Promise<EventStoreRow[]>;
  getBySeq?(
    tenant_id: string,
    goal_id: string,
    goal_seq: number,
    opts?: { signal?: AbortSignal },
  ): Promise<EventStoreRow | null>;
  readSnapshot?(
    goal_id: string,
    opts?: { tenant_id?: string; signal?: AbortSignal },
  ): Promise<{ events: EventStoreRow[]; head?: { last_seq: number; last_hash: string } }>;
  readEvents?(
    goal_id: string,
    after_seq?: number,
    limit?: number,
    opts?: { tenant_id?: string; signal?: AbortSignal },
  ): Promise<EventStoreRow[] | { events: EventStoreRow[]; next_after?: number }>;
}

/** C2 ArtifactStore subset required by store-view (read-only, R27 contract). */
export interface ArtifactStorePort {
  getArtifact(
    goal_id: string,
    sha256: string,
    opts?: { tenant_id?: string; signal?: AbortSignal },
  ): Promise<Uint8Array | string | null>;
}

export interface ContextBuildArgs {
  tenant_id: string;
  goal_id: string;
  phase: GoalState;
  attempt: number;
  awaiting_seq: number;
  allowed_tools: readonly DecisionToolName[];
}

export interface StepExecutorRequest {
  provider: LLMProvider;
  payload: Omit<LLMRequestPayload, "max_tokens">;
  logicalStep: number;
  isFirstAttemptOfTurn: boolean;
  attemptsSoFar: number;
  capAttemptsSoFar?: number;
  maxAttempts: number;
  budgetRemainingTokens: number;
  tokensUsedSoFar: number;
  deadlineAt: number;
  /**
   * R48-01: absolute deadline in the `performance.now()` domain,
   * `min(hostTurnDeadlineMs, projectedInjectedDeadlineMs)`. Count and completion
   * pre-send gates honor it even when the injected clock still shows time left.
   */
  effectiveAbsoluteDeadlineMs?: number;
  /**
   * R49-02: the step executor calls this when a clock sample projects an earlier host
   * deadline than `effectiveAbsoluteDeadlineMs`. The runtime ratchets its turn deadline
   * and rearms the turn timer. Later samples must not move that deadline later.
   */
  onEffectiveDeadlineTightened?: (absoluteHostMs: number) => void;
  signal: AbortSignal;
  secrets: SecretProvider;
  clock: MonotonicClock;
  telemetry?: Telemetry;
  injectPayloadMismatch?: boolean;
  /** Returns true when the cross-turn accumulation overflowed a safe-integer component (R35-03). */
  onUsageDelta?: (inputDelta: number, outputDelta: number) => boolean | void;
  onAttemptSent?: () => void;
  onCapAttemptRecorded?: () => void;
  onAttemptUnsent?: (reason?: "pre_send_connection" | "non_network") => void;
  onCredentialResolved?: (value: string) => void;
  getActiveKnownSecrets?: () => readonly string[];
  rebuildPayloadForSecrets?: (
    known: readonly string[],
  ) => Omit<LLMRequestPayload, "max_tokens"> | Promise<Omit<LLMRequestPayload, "max_tokens">>;
}

export interface StepExecutorOutcome {
  response?: LLMStreamResult;
  attemptsAdded: number;
  capAttemptsAdded?: number;
  usageAdded: { input_tokens: number; output_tokens: number };
  terminalFailure?: {
    failure: "agent_step_limit" | "invalid_decision" | "llm_unavailable";
    detail:
      | "multiple_decisions"
      | "raw_args_unavailable"
      | "retries_exhausted"
      | "attempt_cap"
      | "auth_failed"
      | "circuit_open"
      | "credential_missing"
      | "script_exhausted"
      | "script_mismatch"
      | "budget_insufficient"
      | "adapter_internal_error"
      | "step_limit"
      | "invalid_arguments";
  };
  abortedReason?:
    | "turn_timeout"
    | "kill"
    | "runaway"
    | "lease_lost"
    | "shutdown"
    | "event_sink_failed"
    | "event_sink_timeout";
}

export type StepExecutor = (req: StepExecutorRequest) => Promise<StepExecutorOutcome>;
