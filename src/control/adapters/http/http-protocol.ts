// HTTP parameter parsing and safe error-body mapping for the control plane adapter.
import type { FastifyRequest } from "fastify";
import { GoalId, InvalidValue, redact, safeErrorMessage } from "../../../shared-kernel/index.js";
import { HttpControlError, type ApiErrorCode } from "../../ports/http-deps.js";

const IDEM_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const KILL_ID_RE = /^kill-[0-9a-f]{32}$/;
const UINT_RE = /^[0-9]+$/;

export const FIXED_MESSAGES: Readonly<Record<ApiErrorCode, string>> = {
  bad_input: "bad input",
  unauthenticated: "unauthenticated",
  forbidden: "forbidden",
  not_found: "not found",
  idempotency_conflict: "idempotency conflict",
  too_many_active_goals: "too many active goals",
  not_ready: "not ready",
  internal: "internal error",
};

export const STATUS_BY_CODE: Readonly<Record<ApiErrorCode, number>> = {
  bad_input: 400,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  idempotency_conflict: 409,
  too_many_active_goals: 429,
  not_ready: 503,
  internal: 500,
};

const ALLOWED_ERROR_PATH_SEGMENTS = new Set([
  "id",
  "Idempotency-Key",
  "after",
  "limit",
  "expect_head",
  "expect_seq",
  "objective",
  "target",
  "kind",
  "fixture",
  "scenario",
  "base_commit",
  "allowed_scope",
  "acceptance",
  "command_id",
  "evidence_inline",
  "content",
  "budget",
  "max_tokens",
  "max_agent_turns",
  "max_worker_runs",
  "max_wall_clock_s",
  "trigger",
  "goal_id",
  "invalid_id",
]);

function sanitizeErrorPath(rawPath: string): string {
  if (rawPath === "/") return "/";
  if (!rawPath.startsWith("/")) return "/";
  const segments = rawPath.slice(1).split("/");
  for (const seg of segments) {
    if (!ALLOWED_ERROR_PATH_SEGMENTS.has(seg) && !/^[0-9]{1,3}$/.test(seg)) {
      return "/";
    }
  }
  return rawPath;
}

export function errorPayload(code: ApiErrorCode, requestId: string, opts?: { path?: string; killId?: string }) {
  const safePath = opts?.path ? sanitizeErrorPath(opts.path) : undefined;
  const base = safePath ? safeErrorMessage(code, safePath) : { code, message: FIXED_MESSAGES[code] };
  const body: { code: string; message: string; request_id: string; kill_id?: string } = {
    code: base.code,
    message: base.message,
    request_id: requestId,
  };
  if (opts?.killId && KILL_ID_RE.test(opts.killId)) {
    body.kill_id = opts.killId;
  }
  return { error: body };
}

export function parseGoalIdParam(raw: unknown): string {
  try {
    return GoalId.parse(raw).toString();
  } catch {
    throw new HttpControlError("bad_input", undefined, { path: "/id" });
  }
}

export function parseIdempotencyKeyHeader(req: FastifyRequest, knownSecrets: readonly string[] = []): string {
  const raw = req.headers["idempotency-key"];
  if (typeof raw !== "string" || !IDEM_KEY_RE.test(raw)) {
    throw new HttpControlError("bad_input", undefined, { path: "/Idempotency-Key" });
  }
  // Reject any Idempotency-Key matching C1 secret patterns or knownSecrets before touching storage (A1 #5 / A2 C4).
  if (redact(raw, knownSecrets).text !== raw) {
    throw new HttpControlError("bad_input", undefined, { path: "/Idempotency-Key" });
  }
  return raw;
}

export function parseNonNegIntQuery(raw: unknown, fieldPath: string, defaultVal: number, min: number, max: number): number {
  if (raw === undefined) return defaultVal;
  if (typeof raw !== "string" || !UINT_RE.test(raw)) {
    throw new HttpControlError("bad_input", undefined, { path: fieldPath });
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new HttpControlError("bad_input", undefined, { path: fieldPath });
  }
  return value;
}

export function parseOptionalExpectHead(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !HEX64_RE.test(raw)) {
    throw new HttpControlError("bad_input", undefined, { path: "/expect_head" });
  }
  return raw;
}

export function parseOptionalExpectSeq(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !UINT_RE.test(raw)) {
    throw new HttpControlError("bad_input", undefined, { path: "/expect_seq" });
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new HttpControlError("bad_input", undefined, { path: "/expect_seq" });
  }
  return value;
}

export function safeAuditTarget(req: FastifyRequest): string {
  const params = req.params as Record<string, unknown> | undefined;
  const rawId = params?.["id"];
  if (typeof rawId === "string") {
    try {
      return GoalId.parse(rawId).toString();
    } catch {
      return "*";
    }
  }
  return "*";
}

export function mapErrorToControl(err: unknown): HttpControlError {
  if (err instanceof HttpControlError) return err;
  if (err instanceof InvalidValue) {
    return new HttpControlError("bad_input", undefined, { path: `/${err.reason}` });
  }
  if (err && typeof err === "object") {
    const rec = err as { code?: unknown; name?: unknown; kill_id?: unknown; killId?: unknown; path?: unknown };
    const code = typeof rec.code === "string" ? rec.code : "";
    const name = typeof rec.name === "string" ? rec.name : "";
    const killId =
      typeof rec.killId === "string" ? rec.killId : typeof rec.kill_id === "string" ? rec.kill_id : undefined;

    if (
      code === "bad_input" ||
      code === "FST_ERR_CTP_BODY_TOO_LARGE" ||
      code === "FST_ERR_CTP_INVALID_JSON_BODY" ||
      code === "FST_ERR_CTP_EMPTY_JSON_BODY" ||
      code === "FST_ERR_CTP_INVALID_MEDIA_TYPE" ||
      name === "InvalidEvent"
    ) {
      const path = typeof rec.path === "string" ? rec.path : undefined;
      return new HttpControlError("bad_input", undefined, path ? { path } : undefined);
    }
    if (name === "IdempotencyConflict" || code === "idempotency_conflict") {
      return new HttpControlError("idempotency_conflict");
    }
    if (name === "GoalNotFound" || code === "not_found") {
      return new HttpControlError("not_found");
    }
    if (name === "TooManyActiveGoals" || code === "too_many_active_goals") {
      return new HttpControlError("too_many_active_goals");
    }
    if (name === "StoreUnavailable" || name === "Aborted" || code === "not_ready") {
      return new HttpControlError("not_ready", undefined, killId ? { killId } : undefined);
    }
  }
  return new HttpControlError("internal");
}
