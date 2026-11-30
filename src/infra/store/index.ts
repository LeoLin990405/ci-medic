export { EventStoreFactory } from "./factory.js";
export { operatorAudits } from "./fake/engine.js";
export { storeSession } from "./shell.js";
export type { StoreCreateOptions, StoreHooks } from "./shell.js";
export type { ArtifactStore } from "./artifact-store.js";
export {
  Aborted,
  ArtifactCorrupt,
  CursorRegression,
  EntryNotAllowed,
  GoalNotFound,
  GoalTerminal,
  IdempotencyConflict,
  InvalidEvent,
  KillRequested,
  LeaseLost,
  ProjectionMismatch,
  StaleClaim,
  StoreError,
  StoreUnavailable,
  TooManyActiveGoals,
} from "./errors.js";
export type { FieldFailure, StoreErrorData } from "./errors.js";
export {
  applyMigrations,
  listMigrationFiles,
  runMigrate,
  sha256Bytes,
} from "./migrate.js";
export {
  MIGRATE_DEFAULT_DIR,
  MIGRATE_REFUSED_EXIT,
  MIGRATE_USAGE,
  MIGRATE_USAGE_EXIT,
  migrateCli,
  prepareMigrateArgs,
} from "./postgres/migrate-cli.js";
export type { MigrateCliDeps, MigrateCliResult, MigratePreparation, MigrateRunner } from "./postgres/migrate-cli.js";
export { APP_ROLE_MUTATE_SQL, checkHostStartup, hostFailureLine, startupDecision } from "./startup.js";
export {
  allowedTypes,
  commandFingerprint,
  eventFingerprint,
  newEventId,
  prepareArtifactText,
  prepareAudit,
  prepareEvent,
  prepareLastError,
} from "./common/prepare.js";
