import { redact } from "../../shared-kernel/index.js";

// Named store failures. Serialized form keeps only safe correlation fields,
// field paths, and codes. Driver messages are never attached.

export interface FieldFailure {
  readonly path: string;
  readonly code?: string;
}

export interface StoreErrorData {
  readonly goal_id?: string;
  readonly task_id?: string;
  readonly outbox_id?: string;
  readonly kill_id?: string;
  readonly idem_key?: string;
  readonly errors?: readonly FieldFailure[];
  readonly commit_unknown?: boolean;
  readonly partial?: boolean;
  readonly unreferenced_full?: boolean;
  readonly knownSecrets?: readonly string[];
}

const CORRELATION = ["goal_id", "task_id", "outbox_id", "kill_id", "idem_key"] as const;
const SAFE_VALUE = /^[A-Za-z0-9_.:*-]{1,256}$/;
const SAFE_PATH = /^\/[A-Za-z0-9_./-]{1,200}$/;
const SAFE_CODE = /^[a-z0-9_]{1,64}$/;

function safeValue(value: string | undefined, known: readonly string[]): string | undefined {
  if (value === undefined || !SAFE_VALUE.test(value)) return undefined;
  if (redact(value, known).text !== value) return undefined;
  return value;
}

function safeErrors(errors: readonly FieldFailure[] | undefined, known: readonly string[]): FieldFailure[] | undefined {
  if (errors === undefined) return undefined;
  const kept: FieldFailure[] = [];
  for (const error of errors) {
    const path = scrubPath(error.path, known);
    if (!SAFE_PATH.test(path)) continue;
    const code = error.code !== undefined && SAFE_CODE.test(error.code) ? error.code : undefined;
    kept.push(code === undefined ? { path } : { path, code });
  }
  return kept;
}

function scrubPath(path: string, known: readonly string[]): string {
  if (!path.startsWith("/")) return path;
  return `/${path.slice(1).split("/").map((part) => {
    if (part.length === 0 || /^\d+$/.test(part)) return part;
    return redact(part, known).text === part ? part : "_";
  }).join("/")}`;
}

export class StoreError extends Error {
  readonly code: string;
  readonly goal_id?: string;
  readonly task_id?: string;
  readonly outbox_id?: string;
  readonly kill_id?: string;
  readonly idem_key?: string;
  readonly errors?: readonly FieldFailure[];
  readonly commit_unknown?: boolean;
  readonly partial?: boolean;
  readonly unreferenced_full?: boolean;

  constructor(name: string, data: StoreErrorData = {}) {
    super(name);
    this.name = name;
    this.code = name;
    const known = data.knownSecrets === undefined ? [] : data.knownSecrets;
    for (const key of CORRELATION) {
      const value = safeValue(data[key], known);
      if (value !== undefined) this[key] = value;
    }
    const errors = safeErrors(data.errors, known);
    if (errors !== undefined && errors.length > 0) this.errors = errors;
    if (data.commit_unknown === true) this.commit_unknown = true;
    if (data.partial === true) this.partial = true;
    if (data.unreferenced_full === true) this.unreferenced_full = true;
  }

  toJSON(): Record<string, unknown> {
    const out: Record<string, unknown> = { name: this.name, code: this.code };
    for (const key of CORRELATION) {
      const value = this[key];
      if (value !== undefined) out[key] = value;
    }
    if (this.errors !== undefined) out["errors"] = this.errors;
    if (this.commit_unknown === true) out["commit_unknown"] = true;
    if (this.partial === true) out["partial"] = true;
    if (this.unreferenced_full === true) out["unreferenced_full"] = true;
    return out;
  }
}

function namedError(name: string) {
  return class extends StoreError {
    constructor(data: StoreErrorData = {}) {
      super(name, data);
      this.name = name;
    }
  };
}

export const LeaseLost = namedError("LeaseLost");
export const IdempotencyConflict = namedError("IdempotencyConflict");
export const GoalNotFound = namedError("GoalNotFound");
export const GoalTerminal = namedError("GoalTerminal");
export const KillRequested = namedError("KillRequested");
export const EntryNotAllowed = namedError("EntryNotAllowed");
export const StaleClaim = namedError("StaleClaim");
export const ProjectionMismatch = namedError("ProjectionMismatch");
export const InvalidEvent = namedError("InvalidEvent");
export const CursorRegression = namedError("CursorRegression");
export const TooManyActiveGoals = namedError("TooManyActiveGoals");
export const ArtifactCorrupt = namedError("ArtifactCorrupt");
export const Aborted = namedError("Aborted");
export const TransactionClosed = namedError("TransactionClosed");

export class StoreUnavailable extends StoreError {
  constructor(data: StoreErrorData = {}) {
    super("StoreUnavailable", data);
    this.name = "StoreUnavailable";
  }

  /** Drops the driver error. Callers pass it so it cannot be attached by accident. */
  static wrap(_driver: unknown, data: StoreErrorData = {}): StoreUnavailable {
    return new StoreUnavailable(data);
  }
}

/**
 * A cause safe to attach at the storage boundary. The message is the errno
 * or the error name. The original message and stack, which name host paths,
 * are not copied (R22-06).
 */
export function scrubIoCause(error: unknown): Error | undefined {
  if (!(error instanceof Error)) return undefined;
  const rawCode = (error as { code?: unknown }).code;
  const code = typeof rawCode === "string" && /^[A-Z][A-Z0-9]*$/.test(rawCode) ? rawCode : undefined;
  const label = code ?? "Error";
  const cause = new Error(label);
  cause.name = label;
  if (code !== undefined) (cause as { code?: string }).code = code;
  cause.stack = label;
  const nested = (error as { cause?: unknown }).cause;
  if (nested instanceof Error) {
    const inner = scrubIoCause(nested);
    if (inner !== undefined) (cause as { cause?: unknown }).cause = inner;
  }
  return cause;
}

