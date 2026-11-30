// Shared write path: C1 pipeline, then payload hash and event hash.
import { createHmac } from "node:crypto";
import {
  eventHash,
  payloadSha256,
  redact,
  redactThenTruncate,
  validateEvent,
  writePipeline,
} from "../../../shared-kernel/index.js";
import { EntryNotAllowed, InvalidEvent } from "../errors.js";
import type { FieldFailure } from "../errors.js";
import { allowedTypes } from "./entry-matrix.js";
import type { CommandKind, StoreEntry } from "./entry-matrix.js";
import { eventFingerprint } from "./fingerprint.js";

export { allowedTypes } from "./entry-matrix.js";
export type { CommandKind, StoreEntry } from "./entry-matrix.js";
export { commandFingerprint, eventFingerprint } from "./fingerprint.js";
export type { CommandFingerprintInput, FingerprintInput } from "./fingerprint.js";
export { newEventId } from "./ids.js";

const ARTIFACT_MAX_BYTES = 10 * 1024 * 1024;
const LAST_ERROR_MAX_BYTES = 2048;
const SAFE_MAX = 9007199254740991;
const TASK_ID = /^t_[0-9A-HJKMNP-TV-Z]{26}$/;
const STEP_ID = /^s[1-4]$/;
const GLOB = /^[A-Za-z0-9._/*?-]{1,200}$/;
const GOAL_STATES = new Set(["classify", "plan", "dispatch", "working", "reviewing", "recover", "final_review", "finalize", "finished", "stopped"]);
const SIZES = new Set(["small", "large"]);
const OUTCOMES = new Set(["fixed", "diagnosed_only"]);
const STOP_REASONS = new Set(["kill_switch", "budget_exhausted", "worker_timeout", "worker_crashed", "scope_violation", "policy_denied", "invalid_decision", "agent_step_limit", "review_rejected_twice", "replan_exhausted", "untrusted_instruction", "bad_input", "llm_unavailable", "internal_error", "runaway_detected", "sandbox_unavailable"]);
const PROJECTION_SOURCES = new Set(["normal", "emergency"]);
const TASK_ROLES = new Set(["worker", "reviewer"]);
const TASK_STATES = new Set(["pending", "running", "succeeded", "failed", "discarded"]);
const EXECUTORS = new Set(["claude-code", "codex", "mock", "review"]);
const TASK_FAILURES = new Set(["exited", "timeout", "killed", "crashed", "cancelled", "review_rejected", "scope_violation", "runaway_detected"]);
const WORKER_EXITS = new Set(["exited", "timeout", "killed", "crashed", "cancelled"]);
const CHECK_IDS = new Set(["fresh_clone_tests", "scope", "tests_untouched", "no_new_deps", "no_ci_or_lockfile_change", "no_skip_only_or_deleted", "no_secrets_in_diff"]);
const CREATE_ARTIFACT_KINDS = new Set(["ci_log", "worker_output"]);
const ARTIFACT_KINDS = new Set(["ci_log", "diff", "argv", "context", "trace", "worker_output"]);
const ACTION = /^[a-z_]{1,48}$/;
const GOAL_OR_STAR = /^(g_[0-9A-HJKMNP-TV-Z]{26}|\*)$/;
const REQUEST_ID = /^r_[0-9A-HJKMNP-TV-Z]{26}$/;
const KILL_ID = /^kill-[0-9a-f]{32}$/;
const ROLES = new Set(["viewer", "operator", "admin"]);

export interface EventDraft {
  readonly type: string;
  readonly v: number;
  readonly actor: string;
  readonly payload: unknown;
  readonly idem_key: string;
  readonly task_id: string | null;
  readonly causation_id: string | null;
}

export interface PrepareContext {
  readonly entry: StoreEntry;
  readonly commandKind?: CommandKind;
  readonly tenant_id: string;
  readonly goal_id: string;
  readonly goal_seq: number;
  readonly id: string;
  readonly ts: string;
  readonly prev_hash: string;
  readonly knownSecrets?: readonly string[];
}

export interface PreparedEvent {
  readonly envelope: Record<string, unknown>;
  readonly fingerprint: string;
}

export interface AuditDraft {
  readonly role: string;
  readonly action: string;
  readonly target: string;
  readonly request_id: string;
  readonly kill_id: string | null;
  readonly knownSecrets?: readonly string[];
}

export interface PreparedAudit {
  readonly role: string;
  readonly action: string;
  readonly target: string;
  readonly request_id: string;
  readonly kill_id: string | null;
}

export function assertNoSecret(value: string, path: string, known: readonly string[]): void {
  assertClear(value, path, known);
}

const STRUCTURAL_KEYS = ["source", "external_ref", "trace_id", "request_id", "task_id", "idem_key", "actor"] as const;

export function assertPayloadClear(payload: unknown, known: readonly string[]): void {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return;
  const record = payload as Record<string, unknown>;
  for (const key of STRUCTURAL_KEYS) {
    const value = record[key];
    if (typeof value === "string") assertClear(value, `/${key}`, known);
  }
}

/** Structural fields are rejected before a lookup, a projection write, or an error that would copy them. */
export function assertEventDraftClear(draft: EventDraft, known: readonly string[]): void {
  assertClear(draft.idem_key, "/idem_key", known);
  assertClear(draft.actor, "/actor", known);
  assertClear(draft.type, "/type", known);
  if (draft.task_id !== null) assertClear(draft.task_id, "/task_id", known);
  if (draft.causation_id !== null) assertClear(draft.causation_id, "/causation_id", known);
  assertPayloadClear(draft.payload, known);
}

export function assertProjectionClear(
  patch: {
    state?: string;
    outcome?: string;
    stop_reason?: string;
    projection_source?: string;
    size?: string;
    phase?: string;
  },
  known: readonly string[],
): void {
  if (patch.stop_reason !== undefined) assertClear(patch.stop_reason, "/stop_reason", known);
  if (patch.outcome !== undefined) assertClear(patch.outcome, "/outcome", known);
  if (patch.state !== undefined) assertClear(patch.state, "/state", known);
  if (patch.projection_source !== undefined) assertClear(patch.projection_source, "/projection_source", known);
  if (patch.size !== undefined) assertClear(patch.size, "/size", known);
  const phase = "phase" in patch ? patch.phase : undefined;
  if (phase !== undefined) assertClear(phase, "/phase", known);
  if (patch.size !== undefined && !SIZES.has(patch.size)) fail("/size");
  if (patch.state !== undefined && !GOAL_STATES.has(patch.state)) fail("/state");
  if (patch.outcome !== undefined && !OUTCOMES.has(patch.outcome)) fail("/outcome");
  if (patch.stop_reason !== undefined && !STOP_REASONS.has(patch.stop_reason)) fail("/stop_reason");
  if (patch.projection_source !== undefined && !PROJECTION_SOURCES.has(patch.projection_source)) fail("/projection_source");
  if (phase !== undefined && !GOAL_STATES.has(phase)) fail("/phase");
}

export interface PreparedTask {
  readonly id: string;
  readonly role: string;
  readonly step_id: string | null;
  readonly plan_version: number;
  readonly executor: string;
  readonly objective: string;
  readonly scope_globs: readonly string[];
  readonly state: string;
  readonly attempt: number;
  readonly retry_of: string | null;
  readonly result: unknown;
  readonly failure: string | null;
}

/** Enum, shape, and secret checks for the task row that is about to be bound. */
export function prepareTaskProjection(task: Record<string, unknown>, known: readonly string[]): PreparedTask {
  rejectKnownSecrets(task, known);
  const id = task["id"] ?? task["task_id"];
  if (typeof id !== "string" || !TASK_ID.test(id)) fail("/task_id");
  const role = typeof task["role"] === "string" ? task["role"] : "worker";
  const state = typeof task["state"] === "string" ? task["state"] : "pending";
  const executor = typeof task["executor"] === "string" ? task["executor"] : "mock";
  const objective = typeof task["objective"] === "string" ? task["objective"] : "";
  const plan = task["plan_version"] === undefined ? 1 : task["plan_version"];
  const attempt = task["attempt"] === undefined ? 1 : task["attempt"];
  const step = task["step_id"] === undefined ? null : task["step_id"];
  const retry = task["retry_of"] === undefined ? null : task["retry_of"];
  const failure = task["failure"] === undefined ? null : task["failure"];
  const globs = task["scope_globs"] === undefined ? [] : task["scope_globs"];
  const result = task["result"] === undefined ? null : task["result"];
  if (!TASK_ROLES.has(role)) fail("/role");
  if (!TASK_STATES.has(state)) fail("/state");
  if (!EXECUTORS.has(executor)) fail("/executor");
  if (objective.length < 1 || objective.length > 4000) fail("/objective");
  if (!safeInt(plan, 0)) fail("/plan_version");
  if (!safeInt(attempt, 1)) fail("/attempt");
  if (step !== null && (typeof step !== "string" || !STEP_ID.test(step))) fail("/step_id");
  if (retry !== null && (typeof retry !== "string" || !TASK_ID.test(retry))) fail("/retry_of");
  if (failure !== null && (typeof failure !== "string" || !TASK_FAILURES.has(failure))) fail("/failure");
  if (!Array.isArray(globs) || globs.length > 10) fail("/scope_globs");
  const scope: string[] = [];
  for (const glob of globs) {
    if (typeof glob !== "string" || !GLOB.test(glob)) fail("/scope_globs");
    scope.push(glob);
  }
  return {
    id,
    role,
    step_id: typeof step === "string" ? step : null,
    plan_version: plan,
    executor,
    objective,
    scope_globs: scope,
    state,
    attempt,
    retry_of: typeof retry === "string" ? retry : null,
    result: taskResult(result),
    failure: typeof failure === "string" ? failure : null,
  };
}

/** createGoal accepts two kinds. putArtifact accepts the six stored kinds. */
export function assertArtifactKind(
  kind: string,
  where: "createGoal" | "putArtifact",
  known: readonly string[],
  goalId?: string,
): void {
  assertClear(kind, "/kind", known);
  const allowed = where === "createGoal" ? CREATE_ARTIFACT_KINDS : ARTIFACT_KINDS;
  if (!allowed.has(kind)) {
    throw new InvalidEvent(goalId === undefined
      ? { errors: [{ path: "/kind", code: "invalid" }] }
      : { goal_id: goalId, errors: [{ path: "/kind", code: "invalid" }] });
  }
}

export function prepareEvent(draft: EventDraft, ctx: PrepareContext): PreparedEvent {
  const known = ctx.knownSecrets === undefined ? [] : [...ctx.knownSecrets];
  assertClear(draft.idem_key, "/idem_key", known);
  assertClear(draft.actor, "/actor", known);
  assertClear(draft.type, "/type", known);
  if (draft.task_id !== null) assertClear(draft.task_id, "/task_id", known);
  if (draft.causation_id !== null) assertClear(draft.causation_id, "/causation_id", known);
  assertPayloadClear(draft.payload, known);
  const allowed = allowedTypes(ctx.entry, ctx.commandKind);
  if (!allowed.includes(draft.type)) {
    throw new EntryNotAllowed(correlation(ctx, draft));
  }
  rejectNonJson(draft.payload, "/payload", known);
  const piped = writePipeline(`events/${draft.type}.v${draft.v}.schema.json`, draft.payload, { known });
  if (!piped.ok) throw invalid(piped.errors, ctx, draft, known, "/payload");
  const payload = markTruncation(piped.value);
  const envelope: Record<string, unknown> = {
    tenant_id: ctx.tenant_id,
    goal_id: ctx.goal_id,
    goal_seq: ctx.goal_seq,
    id: ctx.id,
    ts: ctx.ts,
    task_id: draft.task_id,
    causation_id: draft.causation_id,
    type: draft.type,
    v: draft.v,
    actor: draft.actor,
    payload,
    payload_sha256: payloadSha256(payload),
    idem_key: draft.idem_key,
    prev_hash: ctx.prev_hash,
  };
  envelope["hash"] = eventHash(envelope);
  const checked = validateEvent(envelope);
  if (!checked.ok) throw invalid(checked.errors, ctx, draft, known);
  const taskId = envelope["task_id"];
  const causationId = envelope["causation_id"];
  return {
    envelope,
    fingerprint: eventFingerprint({
      type: draft.type,
      v: draft.v,
      actor: draft.actor,
      task_id: typeof taskId === "string" ? taskId : null,
      causation_id: typeof causationId === "string" ? causationId : null,
      payload_sha256: String(envelope["payload_sha256"]),
    }),
  };
}

export function prepareAudit(draft: AuditDraft): PreparedAudit {
  const known = draft.knownSecrets === undefined ? [] : [...draft.knownSecrets];
  assertClear(draft.role, "/role", known);
  assertClear(draft.action, "/action", known);
  assertClear(draft.target, "/target", known);
  assertClear(draft.request_id, "/request_id", known);
  if (draft.kill_id !== null) assertClear(draft.kill_id, "/kill_id", known);
  if (!ROLES.has(draft.role) || !ACTION.test(draft.action) || !GOAL_OR_STAR.test(draft.target) || !REQUEST_ID.test(draft.request_id)) {
    throw new InvalidEvent({ errors: [{ path: "/audit", code: "invalid" }] });
  }
  if (draft.kill_id !== null && !KILL_ID.test(draft.kill_id)) {
    throw new InvalidEvent({ errors: [{ path: "/kill_id", code: "invalid" }] });
  }
  return {
    role: draft.role,
    action: draft.action,
    target: draft.target,
    request_id: draft.request_id,
    kill_id: draft.kill_id,
  };
}

/** One kill context: the audit row uses the kill id argument, and the three ids must agree. */
export function bindKillAudit(
  target: string,
  killId: string,
  meta: { request_id: string; audit: Record<string, unknown> },
  known: readonly string[],
): PreparedAudit {
  assertStructural(target, "/target", known);
  assertStructural(killId, "/kill_id", known);
  assertStructural(meta.request_id, "/request_id", known);
  const request = meta.audit["request_id"];
  const auditTarget = meta.audit["target"];
  const suppliedKill = meta.audit["kill_id"];
  if (typeof request !== "string" || request !== meta.request_id) {
    throw new InvalidEvent({ errors: [{ path: "/request_id", code: "invalid" }] });
  }
  if (typeof auditTarget !== "string" || auditTarget !== target) {
    throw new InvalidEvent({ errors: [{ path: "/target", code: "invalid" }] });
  }
  if (suppliedKill !== undefined && suppliedKill !== null && suppliedKill !== killId) {
    throw new InvalidEvent({ errors: [{ path: "/kill_id", code: "invalid" }] });
  }
  const role = meta.audit["role"];
  const action = meta.audit["action"];
  return prepareAudit({
    role: typeof role === "string" ? role : "",
    action: typeof action === "string" ? action : "",
    target,
    request_id: meta.request_id,
    kill_id: killId,
    knownSecrets: known,
  });
}

export function prepareLastError(text: string, known: readonly string[]): string {
  return redactThenTruncate(text, [...known], LAST_ERROR_MAX_BYTES).text;
}

export type CommandFailure = { retry_in_ms: number; error: string } | { dead: { error_code: string; error: string } };

/**
 * The one canonical draft normalization shared by the write path and the
 * replay digest (R12-04). Omitted `v` defaults to 1 and optional ids become
 * null exactly as the engines' write normalization does, so the digest
 * covers what the write path will store — never the raw undefined holes
 * that JCS cannot encode.
 */
export function canonicalDraft(raw: Record<string, unknown>): EventDraft {
  const task = raw["task_id"];
  const cause = raw["causation_id"];
  return {
    type: typeof raw["type"] === "string" ? raw["type"] : "",
    v: typeof raw["v"] === "number" ? raw["v"] : 1,
    actor: typeof raw["actor"] === "string" ? raw["actor"] : "",
    payload: raw["payload"],
    idem_key: typeof raw["idem_key"] === "string" ? raw["idem_key"] : "",
    task_id: typeof task === "string" ? task : null,
    causation_id: typeof cause === "string" ? cause : null,
  };
}

/**
 * Domain separation for `outbox.last_params_sha256` (R11-06, R12-05).
 * Default (no key): a SHA-256 over the C1 REDACTED params plus redaction
 * metadata. Zero raw secret bytes enter the unkeyed hash, so DB/backup
 * readers get no offline brute-force oracle. A redacted unkeyed digest is
 * tagged and is not a replay proof: the stored bytes cannot tell two raw
 * secrets apart (R13-06). A literal "[REDACTED]" input is was_redacted
 * false, so it still does not collide with a real secret.
 */
const LAST_PARAMS_DOMAIN = "c2:last_params_sha256:redacted:v3";
/** Unkeyed redacted digests carry this tag and never compare as a replay. */
export const UNKEYED_REDACTED_PREFIX = "unkeyed-redacted-unverifiable:";
/** Keyed mode: HMAC-SHA256 over the canonical RAW params, stable across hosts. */
const LAST_PARAMS_HMAC_DOMAIN = "c2:last_params_sha256:hmac:v3";
const REPLAY_HMAC_MIN_BYTES = 32;

export interface ReplayDigestOptions {
  readonly knownSecrets?: readonly string[] | undefined;
  readonly replayHmacKey?: Uint8Array | string | undefined;
}

/**
 * Validate the optional cross-host replay key at startup (R12-05). A key
 * shorter than 32 bytes, or of the wrong type, fails closed: a weak keyed
 * digest would be worse than the redacted default.
 */
export function replayHmacKeyOf(value: unknown): Uint8Array | string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" && !(value instanceof Uint8Array)) {
    throw new InvalidEvent({ errors: [{ path: "/replayHmacKey", code: "invalid" }] });
  }
  const bytes = typeof value === "string" ? utf8ByteLength(value) : value.byteLength;
  if (bytes < REPLAY_HMAC_MIN_BYTES) {
    throw new InvalidEvent({ errors: [{ path: "/replayHmacKey", code: "invalid" }] });
  }
  return value;
}

/** Redact every string leaf (and key) with C1 redact, tallying hit counts. */
function redactValue(value: unknown, known: readonly string[], tally: { count: number }): unknown {
  if (typeof value === "string") {
    const result = redact(value, known);
    for (const hit of result.hits) tally.count += hit.count;
    return result.text;
  }
  if (Array.isArray(value)) return value.map((item) => redactValue(item, known, tally));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const redKey = redact(key, known);
      for (const hit of redKey.hits) tally.count += hit.count;
      out[redKey.text] = redactValue(item, known, tally);
    }
    return out;
  }
  return value;
}

export function lastParamsDigest(value: unknown, opts?: ReplayDigestOptions): string {
  const key = opts?.replayHmacKey;
  if (key !== undefined) {
    const bytes = typeof key === "string" ? utf8ByteLength(key) : key.byteLength;
    if (bytes < REPLAY_HMAC_MIN_BYTES) {
      throw new InvalidEvent({ errors: [{ path: "/replayHmacKey", code: "invalid" }] });
    }
    try {
      // The frozen shared-kernel public entry does not export jcs, and the
      // dep-cruiser context rule forbids a deep import. HMAC over the
      // canonical payload digest (sha256hex(jcs(...))) keys the same
      // canonical bytes and keeps the cross-host PRF properties.
      return createHmac("sha256", key)
        .update(payloadSha256({ domain: LAST_PARAMS_HMAC_DOMAIN, params: value }))
        .digest("hex");
    } catch {
      throw new InvalidEvent({ errors: [{ path: "/params", code: "invalid" }] });
    }
  }
  const known = opts?.knownSecrets === undefined ? [] : [...opts.knownSecrets];
  const tally = { count: 0 };
  const params = redactValue(value, known, tally);
  try {
    const body = payloadSha256({
      domain: LAST_PARAMS_DOMAIN,
      params,
      was_redacted: tally.count > 0,
      redaction_count: tally.count,
    });
    // The tag is not a secret. Two different raw values that redact the same
    // way share this body, so a match would be a false replay.
    return tally.count > 0 ? `${UNKEYED_REDACTED_PREFIX}${body}` : body;
  } catch {
    // Unencodable input fails before any digest or replay match (R12-04).
    // A constant fallback would let two different malformed calls replay.
    throw new InvalidEvent({ errors: [{ path: "/params", code: "invalid" }] });
  }
}

/** The completeCommand digest over the canonical normalized drafts (R12-04). */
export function completeParamsDigest(drafts: readonly Record<string, unknown>[], opts?: ReplayDigestOptions): string {
  const normalized = drafts.map((draft) => canonicalDraft(draft));
  try {
    return lastParamsDigest(normalized, opts);
  } catch (error) {
    if (!(error instanceof InvalidEvent)) throw error;
    // Keep the payload error when canonicalization fails before the event pipeline.
    for (const draft of normalized) rejectNonJson(draft.payload, "/payload", opts?.knownSecrets ?? []);
    throw error;
  }
}

/**
 * Equality is a replay only for an untagged digest. A tagged unkeyed digest
 * means the params contained a secret, and the stored body cannot prove the
 * raw values were the same (R13-06).
 */
export function replayDigestMatches(stored: unknown, digest: string): boolean {
  if (typeof stored !== "string" || stored.length === 0) return false;
  if (stored.startsWith(UNKEYED_REDACTED_PREFIX) || digest.startsWith(UNKEYED_REDACTED_PREFIX)) return false;
  return stored === digest;
}

export function prepareArtifactText(bytes: Uint8Array, known: readonly string[]): string {
  const text = decodeUtf8(bytes);
  const redacted = redact(text, [...known]).text;
  if (utf8ByteLength(redacted) > ARTIFACT_MAX_BYTES) {
    throw new InvalidEvent({ errors: [{ path: "/bytes", code: "artifact_too_large" }] });
  }
  return redacted;
}

function correlation(ctx: PrepareContext, draft: EventDraft): { goal_id: string; task_id?: string; idem_key?: string } {
  const data: { goal_id: string; task_id?: string; idem_key?: string } = { goal_id: ctx.goal_id };
  if (typeof draft.task_id === "string") data.task_id = draft.task_id;
  if (draft.idem_key.length > 0 && draft.idem_key.length <= 256) data.idem_key = draft.idem_key;
  return data;
}

function invalid(
  errors: readonly { path: string; code?: string }[],
  ctx: PrepareContext,
  draft: EventDraft,
  known: readonly string[],
  prefix = "",
) {
  return new InvalidEvent({
    ...correlation(ctx, draft),
    knownSecrets: known,
    errors: errors.map((error) => {
      const suffix = error.path === "/" ? "" : error.path;
      const raw = `${prefix}${suffix}` || "/payload";
      const path = scrubErrorPath(raw, known);
      const failure: FieldFailure = error.code === undefined ? { path } : { path, code: error.code };
      return failure;
    }),
  });
}

function rejectNonJson(value: unknown, path: string, known: readonly string[]): void {
  const safePath = scrubErrorPath(path, known);
  if (typeof value === "bigint" || typeof value === "function" || typeof value === "symbol") {
    throw new InvalidEvent({ knownSecrets: known, errors: [{ path: safePath, code: "invalid" }] });
  }
  if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)) {
    throw new InvalidEvent({ knownSecrets: known, errors: [{ path: safePath, code: "number_out_of_range" }] });
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => rejectNonJson(item, `${safePath}/${index}`, known));
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      rejectNonJson(child, `${safePath}/${errorSegment(key, known)}`, known);
    }
  }
}

/** Caller object keys are not schema names. A known secret becomes a fixed placeholder. */
function errorSegment(part: string, known: readonly string[]): string {
  if (/^\d+$/.test(part)) return part;
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(part)) return "_";
  if (redact(part, known).text !== part) return "_";
  return part;
}

function scrubErrorPath(path: string, known: readonly string[]): string {
  const body = path.startsWith("/") ? path.slice(1) : path;
  if (body.length === 0) return "/payload";
  return `/${body.split("/").map((part) => errorSegment(part, known)).join("/")}`;
}

function markTruncation(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const payload = value as Record<string, unknown>;
  if (typeof payload["text"] === "string" && payload["text"].includes("[truncated ") && typeof payload["truncated"] === "boolean") {
    payload["truncated"] = true;
  }
  return payload;
}

const STRUCTURAL = /^[A-Za-z0-9_.:*\-]{1,256}$/;
const SPENT_KEYS = ["tokens", "agent_turns", "worker_runs", "wall_clock_s"] as const;
const SPENT_MAX = 9007199254740991;

function fail(path: string): never {
  throw new InvalidEvent({ errors: [{ path, code: "invalid" }] });
}

function safeInt(value: unknown, min: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= SAFE_MAX;
}

function taskResult(value: unknown): unknown {
  if (value == null) return null;
  if (typeof value !== "object" || Array.isArray(value)) fail("/result");
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  const expected = ["exit_reason", "exit_code", "files_changed", "review_failed"];
  if (keys.length !== expected.length || expected.some((key) => !keys.includes(key))) fail("/result");
  const reason = record["exit_reason"];
  if (reason !== null && (typeof reason !== "string" || !WORKER_EXITS.has(reason))) fail("/result/exit_reason");
  const code = record["exit_code"];
  if (code !== null && !safeInt(code, -SAFE_MAX)) fail("/result/exit_code");
  const files = record["files_changed"];
  if (!safeInt(files, 0)) fail("/result/files_changed");
  const review = record["review_failed"];
  if (review !== null) {
    if (!Array.isArray(review) || review.length > 7) fail("/result/review_failed");
    for (const item of review) {
      if (typeof item !== "string" || !CHECK_IDS.has(item)) fail("/result/review_failed");
    }
  }
  return { exit_reason: reason, exit_code: code, files_changed: files, review_failed: review };
}

function assertClear(value: string, path: string, known: readonly string[]): void {
  if (redact(value, known).text !== value) {
    throw new InvalidEvent({ errors: [{ path, code: "secret_in_structural_field" }] });
  }
}

/** Outer kind, task, and payload must use the R2/R23 idempotency key. */
export function assertCommandIdentity(
  goalId: string,
  command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string },
): void {
  const payloadTask = command.payload["task_id"];
  const payloadGoal = command.payload["goal_id"];
  if (payloadTask !== command.task_id) {
    throw new InvalidEvent({ goal_id: goalId, errors: [{ path: "/task_id", code: "invalid" }] });
  }
  if (payloadGoal !== undefined && payloadGoal !== goalId) {
    throw new InvalidEvent({ goal_id: goalId, errors: [{ path: "/goal_id", code: "invalid" }] });
  }
  const reason = command.payload["reason"];
  let expected = "";
  if (command.kind === "start_worker") expected = `start_worker:${command.task_id}`;
  else if (command.kind === "run_review") expected = `run_review:${command.task_id}`;
  else if (command.kind === "stop_worker" && reason === "kill") expected = `stop_worker:${command.task_id}:kill`;
  else if (command.kind === "stop_worker") expected = `stop_worker:${command.task_id}`;
  if (expected.length === 0 || command.idem_key !== expected) {
    throw new InvalidEvent({ goal_id: goalId, errors: [{ path: "/idem_key", code: "invalid" }] });
  }
}

/** Format plus known-secret check for ids that are copied into SQL or errors. */
export function assertStructural(value: string, path: string, known: readonly string[]): void {
  if (!STRUCTURAL.test(value)) throw new InvalidEvent({ errors: [{ path, code: "invalid" }] });
  assertClear(value, path, known);
}

/** Frozen goal.v1 spent object: exact keys, safe integers, no extras, no secrets. */
export function assertSpent(spent: unknown, known: readonly string[]): void {
  if (typeof spent !== "object" || spent === null || Array.isArray(spent)) {
    throw new InvalidEvent({ errors: [{ path: "/spent", code: "invalid" }] });
  }
  const record = spent as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== SPENT_KEYS.length || SPENT_KEYS.some((key) => !keys.includes(key))) {
    throw new InvalidEvent({ errors: [{ path: "/spent", code: "invalid" }] });
  }
  for (const key of SPENT_KEYS) {
    const value = record[key];
    if (typeof value === "string") assertClear(value, `/spent/${key}`, known);
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > SPENT_MAX) {
      throw new InvalidEvent({ errors: [{ path: `/spent/${key}`, code: "invalid" }] });
    }
  }
}

/** Reject a known secret in a projection. The error carries the path, never the value. */
export function rejectKnownSecrets(value: unknown, known: readonly string[], path = ""): void {
  if (typeof value === "string") {
    if (redact(value, [...known]).text !== value) {
      throw new InvalidEvent({ errors: [{ path: path === "" ? "/task" : path, code: "secret_in_structural_field" }] });
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => rejectKnownSecrets(item, known, `${path}/${index}`));
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (redact(key, [...known]).text !== key) {
        throw new InvalidEvent({ errors: [{ path: path === "" ? "/task" : path, code: "secret_in_structural_field" }] });
      }
      rejectKnownSecrets(child, known, `${path}/${key}`);
    }
  }
}

function decodeUtf8(bytes: Uint8Array): string {
  const host = globalThis as {
    TextDecoder?: new (label: string, options: { fatal: boolean }) => { decode(input: Uint8Array): string };
  };
  if (host.TextDecoder === undefined) {
    throw new InvalidEvent({ errors: [{ path: "/bytes", code: "artifact_not_utf8" }] });
  }
  try {
    return new host.TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new InvalidEvent({ errors: [{ path: "/bytes", code: "artifact_not_utf8" }] });
  }
}

function utf8ByteLength(text: string): number {
  let total = 0;
  for (let index = 0; index < text.length;) {
    const point = text.codePointAt(index) ?? 0;
    if (point <= 0x7f) total += 1;
    else if (point <= 0x7ff) total += 2;
    else if (point <= 0xffff) total += 3;
    else total += 4;
    index += point > 0xffff ? 2 : 1;
  }
  return total;
}
