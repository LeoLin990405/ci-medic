export const contextId = "control";
export {
  createHttpServer,
  deriveRestartStableInstanceId,
  runHostWriteConfinementSelfTest,
  runHostWriteConfinementSelfTestAsync,
} from "./adapters/http/server.js";
export type {
  ControlHttpServer,
  HostWriteConfinementSelfTestAsyncOptions,
  HostWriteConfinementSelfTestOptions,
  HttpInjectRequest,
  HttpInjectResponse,
  HttpServerOptions,
} from "./adapters/http/server.js";
export {
  authenticateBearer,
  checkRole,
  hashRoleTokens,
  hashToken,
  isLoopbackHost,
  parseRoleMatrix,
} from "./application/rbac.js";
export type { DigestCompare, OperationAuth, RoleTokenHashes } from "./application/rbac.js";
export { evaluateDrainState, followGoal, FollowUnreachableError } from "./application/follow.js";
export type {
  DrainState,
  FollowGoalOptions,
  FollowGoalResult,
  FollowPage,
  FollowTerminal,
} from "./application/follow.js";
export { HttpControlError, READINESS_CHECK_NAMES } from "./ports/http-deps.js";
export type {
  ApiErrorCode,
  AuditEntry,
  AuditSink,
  ControlGoalService,
  ControlLogger,
  ControlSpan,
  ControlTelemetry,
  ControlTraceService,
  MinRole,
  ReadinessCheckName,
  ReadinessChecks,
  Role,
  WriteConfinementKind,
} from "./ports/http-deps.js";
export { ApiAbortedError, ApiHttpError, ApiMalformedJsonError, ApiUnreachableError } from "./ports/api-client.js";
export type {
  ApiClient,
  GetTraceApiOptions,
  GoalEventsApiPage,
  KillAllApiResult,
  KillGoalApiResult,
  SubmitGoalApiInput,
  SubmitGoalApiResult,
} from "./ports/api-client.js";
// C7 CLI acceptance and consumers resolve the CommandRunner factory from Control.
export { CommandRunnerFactory } from "../intake/index.js";
export { ApiClientFactory } from "./adapters/cli/api-client-factory.js";
export type { FakeApiClientConfig, HttpApiClientConfig, HttpFetchLike, HttpFetchResponseLike } from "./adapters/cli/api-client-factory.js";
export { createLiveHttpTrapExecutionPort } from "./adapters/cli/trap/live-http.js";
export type {
  LiveFixtureBase,
  LiveHttpTrapPortOptions,
  LiveTrapHostEvidence,
  LiveTrapHostEvidenceProvider,
} from "./adapters/cli/trap/live-http.js";
export { EXIT_CODES, EXIT_CODE_TABLE, exitCodeForApiStatus, renderHelpText } from "./adapters/cli/exit-codes.js";
export type { ExitCode, ExitCodeDoc } from "./adapters/cli/exit-codes.js";
export {
  EVENT_CLASS_COLORS,
  formatMonitorLine,
  shouldUseColor,
  stripTerminalControl,
  truncateSummary,
} from "./adapters/cli/terminal.js";
export { createCommandRegistry } from "./adapters/cli/command-registry.js";
export type { CliCommand, CliContext, CliIo, CommandRegistry, FactoryLike } from "./adapters/cli/command-registry.js";
export {
  createDefaultCommandRegistry,
  readLastGoal,
  resolveClientCliConfig,
  runCli,
  saveLastGoal,
  waitForGoal,
} from "./adapters/cli/cli-runner.js";
export type { CliRunOptions, ClientCliConfig, ResolveClientCliConfigOptions } from "./adapters/cli/cli-runner.js";
export {
  deletePendingKill,
  GOAL_ID_RE,
  inspectPendingKills,
  listPendingKills,
  savePendingKill,
} from "./adapters/cli/cli-state.js";
export type { CliStateFsOps, PendingKillInspection, PendingKillRecord } from "./adapters/cli/cli-state.js";
export {
  createFailClosedHostPorts,
  MAX_STORE_INSTANCE_FILE_BYTES,
  resolvePersistentHostStoreIdentity,
  resolvePersistentHostStoreIdentityAsync,
} from "./adapters/http/host-store.js";
export type {
  HostGoalEventStorePort,
  HostStoreFsPromisesOps,
  HostWiredPorts,
} from "./adapters/http/host-store.js";
export { createSigintController } from "./adapters/cli/sigint-controller.js";
export type { ManagedStopSignal, SigintController } from "./adapters/cli/sigint-controller.js";
