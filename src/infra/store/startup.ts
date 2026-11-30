// Host start-up decision. Reads the catalog and privileges. Does not apply SQL.
import { MigrationRefused, type Queryable } from "./migrate.js";

export interface AppliedMigration {
  readonly version: number;
  readonly sha256: string;
}

export type StartupDecision =
  | { ok: true; current: string; latest: string; checksums_ok: true }
  | { ok: false; exitCode: 78; message: string };

const EVENT_UPDATE_COLUMNS = [
  "tenant_id", "goal_id", "goal_seq", "id", "ts", "task_id", "causation_id", "type", "v", "actor",
  "payload", "payload_sha256", "idem_key", "prev_hash", "hash", "fingerprint",
] as const;

const AUDIT_UPDATE_COLUMNS = [
  "tenant_id", "id", "role", "action", "target", "request_id", "kill_id", "ts",
] as const;

export const APP_ROLE_MUTATE_SQL = [
  "SELECT (",
  "has_table_privilege(current_user, 'events', 'UPDATE')",
  "OR has_table_privilege(current_user, 'events', 'DELETE')",
  "OR has_table_privilege(current_user, 'events', 'TRUNCATE')",
  "OR has_table_privilege(current_user, 'operator_audit', 'UPDATE')",
  "OR has_table_privilege(current_user, 'operator_audit', 'DELETE')",
  "OR has_table_privilege(current_user, 'operator_audit', 'TRUNCATE')",
  ...EVENT_UPDATE_COLUMNS.map((column) => `OR has_column_privilege(current_user, 'events', '${column}', 'UPDATE')`),
  ...AUDIT_UPDATE_COLUMNS.map((column) => `OR has_column_privilege(current_user, 'operator_audit', '${column}', 'UPDATE')`),
  ") AS can_mutate",
].join(" ");

const SAFE_REFUSAL = /^[A-Za-z0-9_ .:<>+-]{1,200}$/;

export function hostFailureLine(error: unknown): string {
  if (error instanceof MigrationRefused && SAFE_REFUSAL.test(error.message)) return error.message;
  return "store unavailable";
}

export function startupDecision(
  files: readonly { version: number; sha256: string }[],
  applied: readonly AppliedMigration[],
  canMutate: boolean,
): StartupDecision {
  const latest = files.reduce((max, file) => Math.max(max, file.version), 0);
  const current = applied.reduce((max, row) => Math.max(max, row.version), 0);
  if (current > latest || applied.some((row) => !files.some((file) => file.version === row.version))) {
    return { ok: false, exitCode: 78, message: `schema ahead: ${current} > ${latest}` };
  }
  if (current < latest) {
    return { ok: false, exitCode: 78, message: `schema behind: ${current} < ${latest}` };
  }
  const byVersion = new Map(applied.map((row) => [row.version, row.sha256]));
  for (const file of files) {
    if (byVersion.get(file.version) !== file.sha256) {
      return { ok: false, exitCode: 78, message: `migration ${padVersion(file.version)} checksum mismatch` };
    }
  }
  if (canMutate) {
    return { ok: false, exitCode: 78, message: "events table is writable by app role" };
  }
  return { ok: true, current: String(current), latest: String(latest), checksums_ok: true };
}

export async function checkHostStartup(
  client: Queryable,
  files: readonly { version: number; sha256: string }[],
): Promise<{ current: string; latest: string; checksums_ok: boolean }> {
  let applied: AppliedMigration[] = [];
  try {
    const result = await client.query("SELECT version, sha256 FROM schema_migrations");
    applied = result.rows.map((row) => ({
      version: Number(row["version"]),
      sha256: String(row["sha256"]),
    }));
  } catch (error) {
    if (sqlCode(error) === "42P01") throw new MigrationRefused("schema missing");
    throw new MigrationRefused("migration failed");
  }
  const privileges = await client.query(APP_ROLE_MUTATE_SQL);
  const canMutate = privileges.rows[0]?.["can_mutate"] !== false;
  const decision = startupDecision(files, applied, canMutate);
  if (!decision.ok) throw new MigrationRefused(decision.message);
  return { current: decision.current, latest: decision.latest, checksums_ok: true };
}

function padVersion(version: number): string {
  return String(version).padStart(4, "0");
}

function sqlCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = error.code;
  return typeof code === "string" ? code : undefined;
}
