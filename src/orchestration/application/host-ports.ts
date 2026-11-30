// Port and wire types shared by the composition root (host.ts) and the live C2 wiring
// (live-host-ports.ts). They live in their own module so those two never import each other
// (C1-ARCH-01 `no-circular`).
import type { ExecutorKind } from "../ports/command-executor.js";
import type { LifetimeScope } from "../ports/lifetime-scope.js";
import type { KillPendingGoal } from "./scheduler.js";

export interface ClaimedCommand {
  goalId: string;
  kind: ExecutorKind;
  attempts: number;
  outbox_id?: string;
  claim_token?: string;
  goal_id?: string;
  task_id?: string;
  payload?: unknown;
  claimed_at?: string;
  enqueued_event_id?: string;
  spawn_intent_at?: string | null;
  spawn_host?: string | null;
  /** R23-03: C2's rearm counter for this outbox claim; a newer rearm supersedes a sticky done. */
  rearm_count?: number;
}

export interface LiveFacts {
  live: boolean;
  kill_requested: boolean;
  goal_terminal: boolean;
  stop_requested: boolean;
}

export interface PriorTrace {
  spawn_intent_at: string | null;
  spawn_host: string | null;
  events_for_outbox: readonly unknown[];
  discovered: readonly unknown[];
}

/** Subscribable abort flag. Node's `AbortSignal` satisfies it without a DOM lib. */
export interface ClaimSignal {
  readonly aborted: boolean;
  addEventListener(type: "abort", listener: () => void): void;
}

/**
 * One claim's context (dispatcher.md `ExecContext`): the frozen C2 fences bound to the claim's
 * `(outbox_id, claim_token)`, the Goal's LifetimeScope, and the reads an executor needs.
 */
export interface ExecContext {
  /** The holder that runs this claim. */
  holder: string;
  host_id: string;
  artifacts?: {
    read(name: string): Promise<Uint8Array | null>;
    write(name: string, body: Uint8Array): Promise<void>;
  };
  logger?: { info(line: string): void; warn(line: string): void; error(line: string): void };
  telemetry?: { event(name: string, fields?: Record<string, unknown>): void };
  /** Aborts when the claim's hard deadline fires. */
  signal: ClaimSignal;
  scope: LifetimeScope;
  nowMs(): number;
  /** C2 `assertCommandLive(outbox_id, claim_token, {lock})`. */
  assertLive(opts?: { lock?: boolean }): Promise<LiveFacts>;
  /** C2 `beginSpawn(outbox_id, claim_token)`. */
  beginSpawn(): Promise<{ ok: true; already?: boolean } | { ok: false; reason: string }>;
  /** C2 `appendCommandEvents(outbox_id, claim_token, drafts)`. */
  appendProgress(drafts: readonly unknown[]): unknown;
  /**
   * The executor's own self-check: run on the `commands_ready` doorbell and on every executor
   * wake. The returned function unsubscribes exactly that callback.
   */
  onWake(cb: () => void): () => void;
  /** The whole Goal: the C2 `getGoal` row with the `goal.received` snapshot. */
  getGoalSnapshot(): Promise<unknown>;
  /** Persisted task facts for C6 U-r4-11 (created event, command status, spawn facts, worker lifecycle). */
  getTaskContext(taskId: string, signal?: ClaimSignal): Promise<unknown>;
  /** A test fault point; resolves when the pause is released. */
  pause(point: string): Promise<void>;
  /** C4-FAULT-01 kill injection on the live executor seam. */
  hit?(point: string): void;
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

/** Per-claim artifact adapter bound to the C2 store (C2-ART-01, C4-DSP-02). */
export function bindClaimArtifacts(
  store: unknown,
  claimGoalId: string,
  override?: ExecContext["artifacts"],
): NonNullable<ExecContext["artifacts"]> {
  if (override !== undefined && override !== null) return override;
  const backing = recordOf(store);
  const putArtifact = backing?.["putArtifact"];
  const getArtifact = backing?.["getArtifact"];
  if (typeof putArtifact !== "function" || typeof getArtifact !== "function") {
    const unavailable = (): never => {
      throw Object.assign(new Error("NotImplemented: ArtifactStore"), { code: "StoreUnavailable" });
    };
    return { read: unavailable, write: unavailable };
  }
  const put = putArtifact as (goalId: string, kind: string, bytes: Uint8Array) => unknown;
  const get = getArtifact as (goalId: string, sha256: string) => unknown;
  const rejectCrossGoal = (goalId: string): void => {
    if (goalId !== claimGoalId) {
      throw Object.assign(new Error("artifact cross-goal"), { code: "InvalidEvent" });
    }
  };
  return {
    async read(sha256: string) {
      const value = await Promise.resolve(get.call(store, claimGoalId, sha256));
      return value instanceof Uint8Array ? value : null;
    },
    async write(kind: string, body: Uint8Array) {
      await Promise.resolve(put.call(store, claimGoalId, kind, body));
    },
    putArtifact(goalId: string, kind: string, bytes: Uint8Array) {
      rejectCrossGoal(goalId);
      return Promise.resolve(put.call(store, claimGoalId, kind, bytes));
    },
    getArtifact(goalId: string, sha256: string) {
      rejectCrossGoal(goalId);
      return Promise.resolve(get.call(store, claimGoalId, sha256));
    },
  } as NonNullable<ExecContext["artifacts"]>;
}

export interface HostPorts {
  /** C4-only role mask. Omitted means the production host runs both loops. */
  testRoles?: readonly ("scheduler" | "dispatcher")[];
  claim(lane: "normal" | "stop"): ClaimedCommand | undefined;
  renewLease(goalId: string): void;
  advanceGoal(goalId: string): void | Promise<void>;
  execute(command: ClaimedCommand, ctx?: ExecContext): void | Promise<unknown>;
  recover(command: ClaimedCommand, ctx?: ExecContext): void | Promise<unknown>;
  assertLive?(command: ClaimedCommand, opts?: { lock?: boolean; signal?: { readonly aborted: boolean } }): LiveFacts | Promise<LiveFacts>;
  beginSpawn?(
    command: ClaimedCommand,
  ):
    | { ok: true; already?: boolean }
    | { ok: false; reason: string }
    | Promise<{ ok: true; already?: boolean } | { ok: false; reason: string }>;
  appendProgress?(command: ClaimedCommand, drafts: readonly unknown[]): unknown;
  nowMs?(): number;
  /** Confirm this claim's process is gone. The command is the current `(outbox_id, claim_token)`. */
  confirmGone?(command: ClaimedCommand): boolean;
  /** Stop everything that runs under the claim's identity; `ctx` is the claim's context when the host has it. */
  cleanup?(command: ClaimedCommand, ctx?: ExecContext): Promise<{ confirmed_gone: boolean }> | { confirmed_gone: boolean };
  completeCommand?(outboxId: string, claimToken: string, drafts: readonly unknown[]): unknown;
  failCommand?(outboxId: string, claimToken: string, failure: unknown): unknown;
  knownSecrets?: readonly string[];
  /** C2 `getGoal` with the `goal.received` snapshot, and C2 `getTask`. */
  getGoalSnapshot?(goalId: string): unknown;
  getTaskContext?(taskId: string, signal?: ClaimSignal): unknown;
  onDeadline?(
    command: ClaimedCommand,
    completion: { signal: "aborted"; event: { type?: string; reason?: string } | null; retry_in_ms?: number },
  ): void;
  /** C2 answers asynchronously; a synchronous double may return the rows directly. */
  listGoalsToAdvance(): readonly { goal_id: string }[] | Promise<readonly { goal_id: string }[]>;
  writeHeartbeat(): void;
  listKillPending(): readonly KillPendingGoal[] | Promise<readonly KillPendingGoal[]>;
  /** R19-01: one listed Goal's kill row — kill id and lease holder — read on that Goal's own track, bounded by the store. */
  resolveKillGoal?(goal: KillPendingGoal): KillPendingGoal | undefined | Promise<KillPendingGoal | undefined>;
  heldLeaseEpoch?(goalId: string): number | undefined;
  /** @deprecated Frozen C2 stores have no tryLock; use heldLeaseEpoch instead. */
  tryLock?(goalId: string): boolean;
  hitFault?(point: string): void;
  refreshGuardClock?(): void | Promise<void>;
  renewAllHeldLeases?(): void;
  takeOverForKill(goalId: string, killId: string, taker: string): void | { epoch: number } | Promise<void | { epoch: number }>;
  /** Advance a Goal the kill slot listed; `epoch` is a takeover's lease and `killId` its registered kill. */
  advance(goalId: string, epoch?: number, killId?: string): void;
  listIncompleteKills(input?: { signal?: { readonly aborted?: boolean } }): readonly { kill_id: string; registered_at?: string }[] | Promise<readonly { kill_id: string; registered_at?: string }[]>;
  resumeKill(killId: string, opts?: { signal?: { readonly aborted?: boolean } }): unknown;
  holder?: string;
  maxWorkers?: number;
  runningCount?(lane: "normal" | "stop"): number;
  scheduleTimer?(delayMs: number, fire: () => void): () => void;
  detectRunaway?(
    reason: "commit" | "tool" | "second",
    /** R37-04: when set, evaluate ONLY this Goal's guard (tool callback / per-Goal scan). */
    goalId?: string,
    /** R39-02: the committed `agent.tool.*` seq this callback must wait to be covered. */
    committedSeq?: number,
  ):
    | { abortReason?: string; blockNewTurns?: boolean }
    | Promise<{ abortReason?: string; blockNewTurns?: boolean } | undefined>
    | undefined;
  commitGuard?(hit: { abortReason?: string; blockNewTurns?: boolean }): void;
  abortInference?(): void;
  runningCommands?(): readonly string[];
  stopClaiming?(): void;
  abortTurns?(reason?: "shutdown" | "kill"): void;
  pause?(point: string): Promise<void>;
  /**
   * R19-04: the claim is over without a store receipt having freed it (expired, reaped or
   * re-claimed elsewhere): free this host's execution slot for it. Only the host-local slot is
   * released — C2's own slot is held until the Task's `worker.exited` and the Goal scope until
   * the process is confirmed gone (C4-DSP-08), and neither is this port's to release.
   */
  releaseClaim?(command: ClaimedCommand): void;
  waitTransactions?(budgetMs: number): Promise<"done" | "second" | "timeout">;
  releaseLeases?(): void | PromiseLike<void>;
  /**
   * R19-02: how many lease operations of this host — an acquire, a renewal or a takeover — have not
   * had their receipt applied yet. Shutdown refuses exit 0 while any is outstanding.
   */
  unresolvedLeaseOperations?(): number;
  timeScale?: number;
  /** Executor self-check. The host calls it on the doorbell and every scaled 250 ms. */
  executorWake?(): void;
  /** Drains in-flight goal advances for deterministic tests and shutdown ordering. */
  waitAdvances?(): Promise<void>;
  onExecutorError?(line: string): void;
  /** R37-04: the Goal whose `agent.tool.called` just committed; its guard alone is evaluated. */
  afterToolCommitted?(goalId?: string, committedSeq?: number): void | Promise<void>;
  readGoalTerminal?(goalId: string): "finished" | "stopped" | undefined | Promise<"finished" | "stopped" | undefined>;
  /**
   * R24-04: the authoritative persisted command row (`state`, `rearm_count`) read before a terminal
   * Goal's scope is disposed, so a C2 rearm (done -> pending, rearm_count + 1) that has not reached
   * this host as a new claim still holds the scope (C4-DSP-08/09, C2-CMD-08a[rearm]).
   */
  readPersistedCommand?(outboxId: string):
    | { state?: string; rearm_count?: number }
    | undefined
    | Promise<{ state?: string; rearm_count?: number } | undefined>;
  storeReady?: boolean;
  schedulerHealthy?(): boolean;
  reportRunawayBreach?(goalId: string, error: unknown): void | Promise<void>;
  /** Awaits `disp.after_claim` pause and hit for a freshly claimed command. */
  awaitClaimReady?(command: ClaimedCommand): Promise<void> | undefined;
  executorArtifacts?: ExecContext["artifacts"];
  bindClaimArtifacts?(goalId: string): ExecContext["artifacts"];
  executorLogger?: ExecContext["logger"];
  executorTelemetry?: ExecContext["telemetry"];
  /**
   * R27-04: the host's structured event sink — the composition root's logger. `scope.disposed{goal_id}`
   * is emitted here as the event name with `{ goal_id }` fields, once on genuine disposal, so it can
   * be verified by `scope.disposed{goal_id}` (C4-DSP-09a). It is never an `executor.error` detail.
   * A host built without a sink keeps the legacy `scope.disposed <goal_id>` line observable.
   */
  onScopeEvent?(event: string, fields: Record<string, unknown>): void;
  /**
   * R33-02: the served host installs the one shutdown pipeline. Internal fatal exhaustion calls it
   * instead of releasing leases on its own, so the ticker stops before dispose and a later signal
   * is the same stop.
   */
  attachControlledShutdown?(notify: () => void): void;
}

export interface OrchestrationHost {
  doorbell(): void;
  tick(nowMs: number): void | Promise<void>;
  noteTool(goalId?: string, committedSeq?: number): void | Promise<void>;
  /** Close both claim entries before any drain await. */
  closeClaims(): void;
  shutdown(deps?: {
    secondSignal?: Promise<"second">;
    signals?: { once(event: "SIGINT" | "SIGTERM", listener: () => void): void };
    onArmed?: () => void;
  }): Promise<{ exitCode: 0 | 1 | 130; commandsLeftClaimed: readonly string[] }>;
  /** R33-02: `serveUntilSignal` binds the ticker stop and the single shutdown here. */
  bindControlledShutdown?(notify: () => void): void;
}

/** Frozen C2 store. Claim, lease, and heartbeat names match `store-port`, not a sync adapter. */
export interface WireStore {
  claimCommands(input: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number; signal?: { readonly aborted?: boolean } }): unknown;
  start?(): void | Promise<void>;
  dispose?(): void | Promise<void>;
  subscribe?(
    channel: "goal_events" | "commands_ready",
    onSignal: () => void,
  ): (() => void) | Promise<(() => void) | void> | void;
  recordHeartbeat?(hostId: string): void | Promise<void>;
  acquireLease?(goalId: string, holder: string, ttlMs: number): { epoch: number } | null | Promise<{ epoch: number } | null>;
  renewLease?(goalId: string, holder: string, epoch: number, ttlMs?: number): boolean | Promise<boolean>;
  /** R28-02: the optional cancel signal lets C2 recycle a verification whose local budget ended. */
  assertCommandLive?(
    outboxId: string,
    token: string,
    opts?: { lock?: boolean; signal?: { readonly aborted?: boolean } },
  ): LiveFacts | Promise<LiveFacts>;
  beginSpawn?(outboxId: string, token: string): unknown;
  appendCommandEvents?(outboxId: string, token: string, drafts: readonly unknown[]): unknown;
  getGoal?(goalId: string): unknown;
  getTask?(taskId: string): unknown;
  readEvents?(goalId: string, afterSeq: number, limit: number): unknown;
  readSnapshot?(goalId: string): unknown;
  countRecentEvents?(
    goalId: string,
    windowS: number,
    filter: { exclude_types: string[] },
  ): unknown;
  releaseLease?(goalId: string, holder: string, epoch: number): boolean | Promise<boolean>;
  revokeLease?(goalId: string, holder: string, epoch: number): unknown;
  listGoalsToAdvance?(holder?: string, limit?: number): unknown;
  listKillPending?(): unknown;
  tryLock?(goalId: string): boolean;
  takeOverForKill?(goalId: string, killId: string, taker: string, opts?: { signal?: { readonly aborted?: boolean } }): void | { epoch: number } | Promise<void | { epoch: number }>;
  advance?(goalId: string, epoch?: number): unknown;
  listIncompleteKills?(input?: { signal?: { readonly aborted?: boolean } }): unknown;
  resumeKill?(killId: string, opts?: { signal?: { readonly aborted?: boolean } }): unknown;
  completeCommand(outboxId: string, claimToken: string, drafts: readonly unknown[]): unknown;
  failCommand(outboxId: string, claimToken: string, failure: unknown): unknown;
  withGoalTx(goalId: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown): unknown;
  withEmergencyTx(goalId: string, run: (tx: unknown) => unknown): unknown;
}

export interface WireMachine {
  rehydrate(...args: unknown[]): unknown;
  step(...args: unknown[]): unknown;
  emergencyStop(...args: unknown[]): unknown;
  projection?(...args: unknown[]): unknown;
  detectRunaway?(...args: unknown[]): unknown;
}

export interface WireDeps {
  store: WireStore;
  executors: { get(kind: string): CommandExecutorLike | undefined };
  faults: { hit(point: string): void; pause(point: string): Promise<void> };
  /** When set, `disp.after_claim` blocks the claim until the pause point is released (test env). */
  faultsPauseDir?: string;
  machine: WireMachine;
  policy: { check(...args: unknown[]): unknown };
  runtime: { runTurn(input: unknown): Promise<unknown> };
  contextBuilder: { build(input: unknown): unknown };
  /** C3 `allowedTools(foldedState)`. The live turn passes the caught-up state through it. */
  allowedTools?: (state: unknown) => unknown;
  scheduleTimer?(delayMs: number, fire: () => void): () => void;
  /** C4 test plan only: delay the local abort so the persisted deadline can arbitrate a late result. */
  testInprocessTurnTimeoutFactor?: number;
  confirmGone?(command: ClaimedCommand): boolean;
  knownSecrets?: readonly string[];
  holder?: string;
  maxWorkers?: number;
  schedulerConcurrency?: number;
  testRoles?: readonly ("scheduler" | "dispatcher")[];
  listGoalsToAdvance?(): readonly { goal_id: string }[];
  listKillPending?(): readonly KillPendingGoal[];
  tryLock?(goalId: string): boolean;
  takeOverForKill?(goalId: string, killId: string, taker: string): void | { epoch: number };
  advance?(goalId: string, epoch?: number): void;
  listIncompleteKills?(): readonly { kill_id: string; registered_at?: string; pending_goal_ids?: readonly string[] }[];
  resumeKill?(killId: string, opts?: { signal?: { readonly aborted?: boolean } }): void;
  renewLease?(goalId: string): void;
  advanceGoal?(goalId: string): void;
  timeScale?: number;
  nowMs?: () => number;
  onExecutorError?(line: string): void;
  /** R37-04: the Goal whose `agent.tool.called` just committed; its guard alone is evaluated. */
  afterToolCommitted?(goalId?: string, committedSeq?: number): void | Promise<void>;
  detectRunaway?(
    reason: "commit" | "tool" | "second",
    goalId?: string,
  ):
    | { abortReason?: string; blockNewTurns?: boolean }
    | undefined
    | Promise<{ abortReason?: string; blockNewTurns?: boolean } | undefined>;
  executorArtifacts?: ExecContext["artifacts"];
  executorLogger?: ExecContext["logger"];
  executorTelemetry?: ExecContext["telemetry"];
  /** R27-04: the structured event sink the live ports forward as `HostPorts.onScopeEvent`. */
  onScopeEvent?(event: string, fields: Record<string, unknown>): void;
}

/** The executor surface `WireDeps` hands to the dispatcher; C6 supplies the three kinds. */
export interface CommandExecutorLike {
  kind: string;
  hard_deadline_ms: number;
  execute(cmd: unknown, ctx: unknown): Promise<unknown>;
  recover(cmd: unknown, prior: unknown, ctx: unknown): Promise<unknown>;
  cleanup(cmd: unknown, ctx: unknown): Promise<{ confirmed_gone: boolean }>;
  start?(): unknown;
  dispose?(): unknown;
  onWake?(): void;
}

/** What the composition root finds on the frozen upstream public entries. */
export interface UpstreamDomain {
  EventStoreFactory?: unknown | undefined;
  Goal?: { rehydrate?: ((...args: unknown[]) => unknown) | undefined } | undefined;
  step?: ((...args: unknown[]) => unknown) | undefined;
  projection?: ((...args: unknown[]) => unknown) | undefined;
  allowedTools?: ((...args: unknown[]) => unknown) | undefined;
  emergencyStop?: ((...args: unknown[]) => unknown) | undefined;
  detectRunaway?: ((...args: unknown[]) => unknown) | undefined;
  check?: ((...args: unknown[]) => unknown) | undefined;
  Policy?: { check?: ((...args: unknown[]) => unknown) | undefined } | undefined;
  AgentRuntimeFactory?: { create?: (kind: string, config: unknown) => unknown } | undefined;
  AgentRuntime?: { runTurn?: ((input: unknown, opts?: unknown) => Promise<unknown>) | undefined } | undefined;
  /** C5 publishes either a prebuilt `{ build }` object or a constructible `ContextBuilder` class. */
  ContextBuilder?:
    | { build?: ((...args: unknown[]) => unknown) | undefined }
    | (new (deps: Record<string, unknown>) => { build?: ((...args: unknown[]) => unknown) | undefined })
    | undefined;
  /** C5 optional store-backed GoalView / PromptStore factories used to construct the builder. */
  createStoreGoalView?: ((...args: unknown[]) => unknown) | undefined;
  createPromptStore?: ((...args: unknown[]) => unknown) | undefined;
  /** R23-06: the frozen C5 provider / turn-index / trusted-lock factories (C5-FAC-01). */
  LLMProviderFactory?: { create?: (kind: string, config: unknown) => unknown } | undefined;
  createStoreTurnIndex?: ((...args: unknown[]) => unknown) | undefined;
  createFileTrustedLockReader?: ((...args: unknown[]) => unknown) | undefined;
  /** R24-06: the host-shared breaker registry factory (C5-LLM-02d), one registry per process. */
  createBreakerRegistry?: ((...args: unknown[]) => unknown) | undefined;
}
