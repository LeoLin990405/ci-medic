// Public entry point for c3-orchestration-domain (tasks.md & specs/state-machine.md).
export { Goal } from "./domain/goal.js";
export type { GoalCreateError, GoalCreateResult } from "./domain/goal.js";
export { step } from "./domain/state-machine.js";
export { projection } from "./domain/projection.js";
export { allowedTools } from "./domain/allowed-tools.js";
export { emergencyStop } from "./domain/stop-exit.js";
import { check as policyCheck } from "./domain/policy.js";
export { check } from "./domain/policy.js";
export const Policy = { check: policyCheck };
export { scanOverreach, scanDecisionOverreach } from "./domain/overreach.js";
export { detectRunaway } from "./domain/runaway.js";
export { Budget, mergeBudget, rehydrateBudget } from "./domain/budget.js";
export type {
  BudgetConstructor,
  BudgetData,
  BudgetDimension,
  BudgetError,
} from "./domain/budget.js";
export { deriveId } from "./domain/ids.js";
export type { HashFn, IdPrefix } from "./domain/ids.js";
export { Spent } from "./domain/spent.js";
export type { SpentConstructor, SpentData, SpentInput } from "./domain/spent.js";

export { createGoalEventStorePort } from "./adapters/goal-event-store-port.js";
export type { EventStoreWithGoalQueries } from "./adapters/goal-event-store-port.js";

// C4 live host composition surface used by the test-only Control assembly.
export type { CommandExecutor } from "./ports/command-executor.js";
export type { ClaimedCommand as DispatchedCommand, PriorTrace, ExecContext, OrchestrationHost } from "./application/host-ports.js";
export { wireLiveHost, hostTickIntervalMs, readTimeScale } from "./application/host.js";
export { resolveUpstreamPorts } from "./application/upstream.js";
export type { ExecutorFactoryEntry } from "./application/upstream.js";
export { createCommandExecutorRegistry as CommandExecutorRegistry } from "./application/factories/command-executor-registry.js";
export { createFaultsFactory as FaultsFactory } from "./application/factories/faults-factory.js";
export { createGoalScopeFactory as GoalScopeFactory } from "./application/factories/goal-scope-factory.js";

export type {
  Abortable,
  ArtifactKind,
  StoreSignal,
  BeginSpawnResult,
  ClaimedCommand,
  CompleteCommandResult,
  CreateGoalInput,
  EmergencyTx,
  EnqueueResult,
  EventStore,
  FailCommandResult,
  GoalSnapshot,
  GoalTx,
  IncompleteKill,
  KillRequestOptions,
  KillScope,
  KillState,
  Lease,
  ProjectionUpdate,
  StoredEvent,
} from "./ports/event-store.js";

export { createGoalService } from "./application/goal-service.js";
export type { GoalService, GoalServiceDeps } from "./application/goal-service.js";
export { deriveKillReport, formatKillReport } from "./application/kill-report.js";
export type { KillReport, KillReportRow, KillReportRowKind, KillReportTerminal } from "./application/kill-report.js";
export { requiredSandbox } from "./application/sandbox-policy.js";
export type { SandboxKind, SandboxTargetInput } from "./application/sandbox-policy.js";
export { DEFAULT_BUDGET, DEFAULT_LIMITS, mergeGoalBudget, validateGoalCreateBody } from "./application/goal-validation.js";
export { GoalServiceError } from "./ports/goal-service-ports.js";
export type {
  ActorRole,
  ArtifactBlobStorePort,
  BudgetValue,
  CreateGoalInput as GoalServiceCreateGoalInput,
  CreateGoalResult,
  EventDraft,
  EventEnvelopeRecord,
  FixtureFileFact,
  FixtureFsFacts,
  FlagMap,
  GoalEventStorePort,
  GoalDiagnosticsRecord,
  GoalViewRecord,
  LimitsSnapshot,
  LoadedFixtureInfo,
  ServiceErrorCode,
  StoreAuditRecord,
  TrustedFixtureLoaderPort,
} from "./ports/goal-service-ports.js";
