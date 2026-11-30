// ApiClientFactory: creates "http" or "fake" ApiClient adapters via C1 createFactory (C1-ARCH-02, C7-CLI-05).
import { scanJsonText } from "../../../audit/index.js";
import { createFactory, type FieldError } from "../../../shared-kernel/index.js";
import {
  ApiAbortedError,
  ApiHttpError,
  ApiMalformedJsonError,
  ApiUnreachableError,
  type ApiClient,
  type GetTraceApiOptions,
  type GoalDiagnosticsApiView,
  type GoalEventsApiPage,
  type KillAllApiResult,
  type KillGoalApiResult,
  type KillRequestOptions,
  type ReadRequestOptions,
  type SubmitGoalApiInput,
  type SubmitGoalApiResult,
} from "../../ports/api-client.js";
import { canonicalizeApiUrl } from "./cli-state.js";

const KILL_ID_RE = /^kill-[0-9a-f]{32}$/;
const GOAL_ID_RE = /^g_[0-9A-HJKMNP-TV-Z]{26}$/;
const INSTANCE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function validateKillReceiptBase(raw: unknown): KillGoalApiResult | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (rec["accepted"] !== true) return null;
  if (typeof rec["request_id"] !== "string" || rec["request_id"].trim().length === 0) return null;
  if (typeof rec["kill_id"] !== "string" || !KILL_ID_RE.test(rec["kill_id"])) return null;
  const instanceId =
    typeof rec["instance_id"] === "string" && INSTANCE_ID_RE.test(rec["instance_id"]) ? rec["instance_id"] : undefined;
  return {
    accepted: true,
    request_id: rec["request_id"],
    kill_id: rec["kill_id"],
    ...(instanceId !== undefined ? { instance_id: instanceId } : {}),
  };
}

// R24-01 (A2 #1): a single-Goal kill receipt MUST NOT carry the global `goal_ids` field; accepting it
// would let a global /v1/kill receipt masquerade as a single-Goal stop.
export function validateKillGoalReceipt(raw: unknown): KillGoalApiResult | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if ("goal_ids" in (raw as Record<string, unknown>)) return null;
  return validateKillReceiptBase(raw);
}

export function validateKillAllReceipt(raw: unknown): KillAllApiResult | null {
  const base = validateKillReceiptBase(raw);
  if (!base) return null;
  const rec = raw as Record<string, unknown>;
  const goalIds = rec["goal_ids"];
  if (!Array.isArray(goalIds)) return null;
  for (const g of goalIds) {
    if (typeof g !== "string" || !GOAL_ID_RE.test(g)) return null;
  }
  return {
    ...base,
    goal_ids: [...(goalIds as string[])],
  };
}

// R24-01 (A2 #1): reject malformed/path-traversal Goal IDs BEFORE constructing any /v1/goals/... URL so
// `encodeURIComponent("..") === ".."` can never normalize a single-Goal path into the global /v1/kill.
function assertValidGoalId(goalId: string): void {
  if (!GOAL_ID_RE.test(goalId)) {
    throw new Error("invalid goal_id");
  }
}

// R25-05 (A1 #5 / A2 Imp #2): strict response-payload validation for submitGoal/getGoal so a malicious
// or malformed Goal view (non-ULID id, terminal control bytes, non-numeric budget/spent) can never reach
// saveLastGoal or stdout.
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function isValidBudgetSpent(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  for (const val of Object.values(v)) {
    if (typeof val !== "number" || !Number.isFinite(val) || val < 0) return false;
  }
  return true;
}

function invalidGoalResponse(status: number): ApiHttpError {
  return new ApiHttpError(status, "invalid_goal_response", "invalid goal response payload", null);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function isUtcTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

export function validateGoalDiagnosticsResponse(raw: unknown, goalId: string): GoalDiagnosticsApiView | null {
  if (!isPlainObject(raw) || !exactKeys(raw, ["goal_id", "state", "lease", "outbox", "timers"])) return null;
  if (raw["goal_id"] !== goalId || typeof raw["state"] !== "string" || raw["state"].length === 0) return null;
  let lease: GoalDiagnosticsApiView["lease"];
  if (raw["lease"] === null) {
    lease = null;
  } else {
    const value = raw["lease"];
    if (!isPlainObject(value) || !exactKeys(value, ["epoch", "expires_at", "expired"]) ||
      !Number.isSafeInteger(value["epoch"]) || (value["epoch"] as number) < 1 ||
      !isUtcTimestamp(value["expires_at"]) || typeof value["expired"] !== "boolean") return null;
    lease = { epoch: value["epoch"] as number, expires_at: value["expires_at"], expired: value["expired"] };
  }
  const outbox = raw["outbox"];
  const timers = raw["timers"];
  if (!isPlainObject(outbox) || !exactKeys(outbox, ["items", "truncated"]) || !Array.isArray(outbox["items"]) ||
    outbox["items"].length > 50 || typeof outbox["truncated"] !== "boolean" ||
    !isPlainObject(timers) || !exactKeys(timers, ["items", "truncated"]) || !Array.isArray(timers["items"]) ||
    timers["items"].length > 50 || typeof timers["truncated"] !== "boolean") return null;
  const outboxItems: GoalDiagnosticsApiView["outbox"]["items"][number][] = [];
  for (const item of outbox["items"]) {
    if (!isPlainObject(item) || !exactKeys(item, ["id", "kind", "state", "attempts"]) ||
      typeof item["id"] !== "string" || item["id"].length === 0 ||
      typeof item["kind"] !== "string" || item["kind"].length === 0 ||
      (item["state"] !== "pending" && item["state"] !== "running") ||
      !Number.isSafeInteger(item["attempts"]) || (item["attempts"] as number) < 0) return null;
    outboxItems.push({ id: item["id"], kind: item["kind"], state: item["state"], attempts: item["attempts"] as number });
  }
  const timerItems: GoalDiagnosticsApiView["timers"]["items"][number][] = [];
  for (const item of timers["items"]) {
    if (!isPlainObject(item) || !exactKeys(item, ["purpose", "generation", "due_at"]) ||
      typeof item["purpose"] !== "string" || item["purpose"].length === 0 ||
      !Number.isSafeInteger(item["generation"]) || (item["generation"] as number) < 1 || !isUtcTimestamp(item["due_at"])) return null;
    timerItems.push({ purpose: item["purpose"], generation: item["generation"] as number, due_at: item["due_at"] });
  }
  return {
    goal_id: goalId,
    state: raw["state"],
    lease,
    outbox: { items: outboxItems, truncated: outbox["truncated"] },
    timers: { items: timerItems, truncated: timers["truncated"] },
  };
}

export interface HttpFetchResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly headers?: { get(name: string): string | null };
  text(): Promise<string>;
}

export type HttpFetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    redirect?: "manual" | "follow" | "error";
  },
) => Promise<HttpFetchResponseLike>;

export interface HttpApiClientConfig {
  readonly baseUrl: string;
  readonly readTimeoutMs?: number;
  readonly writeTimeoutMs?: number;
  readonly retryDelaysMs?: ReadonlyArray<number>;
  readonly fetchImpl?: HttpFetchLike;
}

export interface FakeApiClientConfig {
  readonly handler?: Partial<ApiClient>;
}

const DEFAULT_READ_TIMEOUT_MS = 10_000;
const DEFAULT_WRITE_TIMEOUT_MS = 20_000;
const DEFAULT_RETRY_DELAYS_MS: ReadonlyArray<number> = [500, 1000, 2000];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseDbNowMsHeader(headers?: { get(name: string): string | null }): number | undefined {
  const raw = headers?.get("x-cimedic-db-now-ms");
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return undefined;
  return parsed;
}

function parseInstanceIdHeader(headers?: { get(name: string): string | null }): string | undefined {
  const raw = headers?.get("x-cimedic-instance-id");
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!INSTANCE_ID_RE.test(trimmed)) return undefined;
  return trimmed;
}

function parseErrorBody(status: number, raw: string, instanceId?: string): ApiHttpError {
  try {
    const parsed = JSON.parse(raw) as {
      error?: { code?: unknown; message?: unknown; request_id?: unknown; kill_id?: unknown };
    };
    const err = parsed?.error;
    if (err && typeof err === "object") {
      const code = typeof err.code === "string" ? err.code : `http_${status}`;
      const message = typeof err.message === "string" ? err.message : code;
      // R24-04 (A2 Imp #3): bound request_id to the C1 error envelope (1..80 chars) and kill_id to the
      // strict grammar so a hostile backend cannot smuggle arbitrary strings into operator output.
      const reqId =
        typeof err.request_id === "string" && err.request_id.length >= 1 && err.request_id.length <= 80
          ? err.request_id
          : null;
      const killId = typeof err.kill_id === "string" && KILL_ID_RE.test(err.kill_id) ? err.kill_id : undefined;
      return new ApiHttpError(status, code, message, reqId, killId, instanceId);
    }
  } catch {
    // Fall through to generic HTTP error.
  }
  return new ApiHttpError(status, `http_${status}`, `HTTP ${status}`, null, undefined, instanceId);
}

function createHttpApiClient(cfg: HttpApiClientConfig): ApiClient {
  const base = canonicalizeApiUrl(cfg.baseUrl) ?? cfg.baseUrl.replace(/\/+$/, "");
  const readTimeoutMs = cfg.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
  const writeTimeoutMs = cfg.writeTimeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS;
  const retryDelays = cfg.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const fetchFn: HttpFetchLike =
    cfg.fetchImpl ??
    ((url, init) => {
      const fInit: {
        method?: string;
        headers?: Record<string, string>;
        body?: string;
        signal?: AbortSignal;
        redirect?: "manual" | "follow" | "error";
      } = {
        redirect: init?.redirect ?? "manual",
      };
      if (init?.method !== undefined) fInit.method = init.method;
      if (init?.headers !== undefined) fInit.headers = init.headers;
      if (init?.body !== undefined) fInit.body = init.body;
      if (init?.signal !== undefined) fInit.signal = init.signal;
      return fetch(url, fInit as unknown as FetchInit);
    });

  function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new ApiAbortedError());
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new ApiAbortedError());
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async function requestOnce(opts: {
    method: "GET" | "POST";
    path: string;
    token: string;
    idempotencyKey?: string;
    extraHeaders?: Record<string, string>;
    body?: Record<string, unknown>;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<{ status: number; json: unknown; serverNowMs?: number; instanceId?: string }> {
    if (opts.signal?.aborted) {
      throw new ApiAbortedError();
    }
    const ac = new AbortController();
    const onParentAbort = () => ac.abort();
    if (opts.signal) {
      opts.signal.addEventListener("abort", onParentAbort, { once: true });
    }
    const timer = setTimeout(() => ac.abort(), opts.timeoutMs);
    try {
      const headers: Record<string, string> = {
        authorization: `Bearer ${opts.token}`,
      };
      if (opts.idempotencyKey !== undefined) {
        headers["idempotency-key"] = opts.idempotencyKey;
      }
      if (opts.extraHeaders !== undefined) {
        for (const [k, v] of Object.entries(opts.extraHeaders)) {
          headers[k] = v;
        }
      }
      let bodyStr: string | undefined;
      if (opts.body !== undefined) {
        headers["content-type"] = "application/json";
        bodyStr = JSON.stringify(opts.body);
      }
      const reqInit: {
        method: string;
        headers: Record<string, string>;
        body?: string;
        signal: AbortSignal;
        redirect: "manual";
      } = {
        method: opts.method,
        headers,
        signal: ac.signal,
        redirect: "manual",
      };
      if (bodyStr !== undefined) reqInit.body = bodyStr;

      let res: HttpFetchResponseLike;
      let raw: string;
      try {
        res = await fetchFn(`${base}${opts.path}`, reqInit);
        // R10-03 (A1 C2): bound response body reads by the same AbortController/timeout and map
        // post-header disconnects/timeouts into retryable ApiUnreachableError (or ApiAbortedError
        // when the caller's AbortSignal explicitly fired).
        raw = await new Promise<string>((resolveText, rejectText) => {
          if (ac.signal.aborted) {
            rejectText(new Error("response body aborted"));
            return;
          }
          let settled = false;
          const onAbort = () => {
            if (settled) return;
            settled = true;
            rejectText(new Error("response body aborted"));
          };
          ac.signal.addEventListener("abort", onAbort, { once: true });
          Promise.resolve()
            .then(() => res.text())
            .then(
              (text) => {
                if (settled) return;
                settled = true;
                ac.signal.removeEventListener("abort", onAbort);
                resolveText(text);
              },
              (err) => {
                if (settled) return;
                settled = true;
                ac.signal.removeEventListener("abort", onAbort);
                rejectText(err);
              },
            );
        });
      } catch {
        if (opts.signal?.aborted) {
          throw new ApiAbortedError();
        }
        throw new ApiUnreachableError();
      }
      if (res.status === 0 || (res.status >= 300 && res.status < 400)) {
        throw new ApiHttpError(
          res.status,
          "redirect_not_allowed",
          `HTTP ${res.status} redirect refused`,
          null,
        );
      }
      if (!res.ok) {
        // R26-02 (A1 #2 / A2 #4): read the response instance identity BEFORE rejecting, so callers can
        // verify a backend refusal receipt (and distinguish it from a foreign proxy/wrong-service error).
        const instanceId = parseInstanceIdHeader(res.headers);
        throw parseErrorBody(res.status, raw, instanceId);
      }
      let json: unknown = {};
      if (raw.length > 0) {
        const scan = scanJsonText(raw);
        if (!scan.ok) {
          if (opts.signal?.aborted) {
            throw new ApiAbortedError();
          }
          throw new ApiMalformedJsonError(scan.reason === "duplicate_key" ? "duplicate JSON key" : "malformed JSON");
        }
        try {
          json = JSON.parse(raw) as unknown;
        } catch {
          if (opts.signal?.aborted) {
            throw new ApiAbortedError();
          }
          throw new ApiMalformedJsonError("malformed JSON");
        }
      }
      const serverNowMs = parseDbNowMsHeader(res.headers);
      const instanceId = parseInstanceIdHeader(res.headers);
      return {
        status: res.status,
        json,
        ...(serverNowMs !== undefined ? { serverNowMs } : {}),
        ...(instanceId !== undefined ? { instanceId } : {}),
      };
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onParentAbort);
    }
  }

  async function writeWithRetries(opts: {
    path: string;
    token: string;
    idempotencyKey: string;
    extraHeaders?: Record<string, string>;
    body?: Record<string, unknown>;
    signal?: AbortSignal;
  }): Promise<{ status: number; json: unknown; instanceId?: string }> {
    const maxAttempts = retryDelays.length + 1;
    let lastError: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (opts.signal?.aborted) {
        throw new ApiAbortedError();
      }
      try {
        const reqOpts: {
          method: "POST";
          path: string;
          token: string;
          idempotencyKey: string;
          extraHeaders?: Record<string, string>;
          body?: Record<string, unknown>;
          timeoutMs: number;
          signal?: AbortSignal;
        } = {
          method: "POST",
          path: opts.path,
          token: opts.token,
          idempotencyKey: opts.idempotencyKey,
          timeoutMs: writeTimeoutMs,
          ...(opts.extraHeaders ? { extraHeaders: opts.extraHeaders } : {}),
          ...(opts.signal ? { signal: opts.signal } : {}),
        };
        if (opts.body !== undefined) reqOpts.body = opts.body;
        return await requestOnce(reqOpts);
      } catch (err) {
        if (err instanceof ApiAbortedError || opts.signal?.aborted) {
          throw err instanceof ApiAbortedError ? err : new ApiAbortedError();
        }
        lastError = err;
        const retryable = err instanceof ApiUnreachableError || (err instanceof ApiHttpError && err.status === 503);
        if (!retryable || attempt >= retryDelays.length) {
          throw err;
        }
        await sleepAbortable(retryDelays[attempt]!, opts.signal);
      }
    }
    throw lastError;
  }

  return {
    async submitGoal(
      input: SubmitGoalApiInput,
      token: string,
      signal?: AbortSignal,
    ): Promise<SubmitGoalApiResult> {
      const { status, json } = await writeWithRetries({
        path: "/v1/goals",
        token,
        idempotencyKey: input.idempotencyKey,
        body: input.body,
        ...(signal ? { signal } : {}),
      });
      if (
        (status !== 200 && status !== 201) ||
        !isPlainObject(json) ||
        typeof json["id"] !== "string" ||
        !GOAL_ID_RE.test(json["id"]) ||
        (json["budget"] !== undefined && !isValidBudgetSpent(json["budget"])) ||
        (json["spent"] !== undefined && !isValidBudgetSpent(json["spent"]))
      ) {
        throw invalidGoalResponse(status);
      }
      return { created: status === 201, goal: json };
    },

    async getGoal(
      goalId: string,
      token: string,
      signal?: AbortSignal,
      opts?: ReadRequestOptions,
    ): Promise<Record<string, unknown>> {
      assertValidGoalId(goalId);
      const { json, instanceId } = await requestOnce({
        method: "GET",
        path: `/v1/goals/${encodeURIComponent(goalId)}`,
        token,
        timeoutMs: readTimeoutMs,
        ...(signal ? { signal } : {}),
      });
      if (opts?.expectInstanceId !== undefined && instanceId !== opts.expectInstanceId) {
        throw new ApiHttpError(
          409,
          "instance_id_mismatch",
          `backend instance_id mismatch on goal read (expected ${opts.expectInstanceId}, received ${instanceId ?? "missing"})`,
          null,
        );
      }
      if (
        !isPlainObject(json) ||
        json["id"] !== goalId ||
        typeof json["state"] !== "string" ||
        (json["budget"] !== undefined && !isValidBudgetSpent(json["budget"])) ||
        (json["spent"] !== undefined && !isValidBudgetSpent(json["spent"]))
      ) {
        throw invalidGoalResponse(200);
      }
      return json;
    },

    async getGoalDiagnostics(goalId: string, token: string, signal?: AbortSignal): Promise<GoalDiagnosticsApiView> {
      assertValidGoalId(goalId);
      const { json } = await requestOnce({
        method: "GET",
        path: `/v1/goals/${encodeURIComponent(goalId)}/diagnostics`,
        token,
        timeoutMs: readTimeoutMs,
        ...(signal ? { signal } : {}),
      });
      const diagnostics = validateGoalDiagnosticsResponse(json, goalId);
      if (!diagnostics) throw new ApiHttpError(200, "invalid_goal_diagnostics_response", "invalid goal diagnostics response", null);
      return diagnostics;
    },

    async getGoalEvents(
      goalId: string,
      opts: {
        readonly after: number;
        readonly limit: number;
        readonly signal?: AbortSignal;
        readonly expectInstanceId?: string;
      },
      token: string,
    ): Promise<GoalEventsApiPage> {
      assertValidGoalId(goalId);
      const { json, serverNowMs, instanceId } = await requestOnce({
        method: "GET",
        path: `/v1/goals/${encodeURIComponent(goalId)}/events?after=${opts.after}&limit=${opts.limit}`,
        token,
        timeoutMs: readTimeoutMs,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      if (opts.expectInstanceId !== undefined && instanceId !== opts.expectInstanceId) {
        throw new ApiHttpError(
          409,
          "instance_id_mismatch",
          `backend instance_id mismatch on events read (expected ${opts.expectInstanceId}, received ${instanceId ?? "missing"})`,
          null,
        );
      }
      // Q-C7-DB-CLOCK (R12-02 / A1 Imp #2 / A2 Imp #2): Do NOT derive server_now_ms from HTTP Date header or
      // client Date.now(). Authoritative `x-cimedic-db-now-ms` header ALWAYS overrides any JSON `server_now_ms`.
      const page = json as GoalEventsApiPage;
      return {
        ...page,
        ...(serverNowMs !== undefined ? { server_now_ms: serverNowMs } : {}),
        ...(instanceId !== undefined ? { instance_id: instanceId } : {}),
      };
    },

    async killGoal(
      goalId: string,
      idempotencyKey: string,
      token: string,
      signal?: AbortSignal,
      opts?: KillRequestOptions,
    ): Promise<KillGoalApiResult> {
      assertValidGoalId(goalId);
      const extraHeaders =
        opts?.expectInstanceId !== undefined
          ? { "x-cimedic-expect-instance-id": opts.expectInstanceId }
          : undefined;
      const { status, json, instanceId } = await writeWithRetries({
        path: `/v1/goals/${encodeURIComponent(goalId)}/kill`,
        token,
        idempotencyKey,
        ...(extraHeaders ? { extraHeaders } : {}),
        ...(signal ? { signal } : {}),
      });
      if (status !== 202) {
        throw new ApiHttpError(
          status,
          "invalid_kill_receipt",
          `expected HTTP 202 for kill, received HTTP ${status}`,
          null,
        );
      }
      const validated = validateKillGoalReceipt(json);
      if (!validated) {
        throw new ApiHttpError(status, "invalid_kill_receipt", "invalid kill receipt payload", null);
      }
      // R28-01 (A1 #1 / A2 #1): instance identity is verified ONLY from the HTTP transport response
      // header. A missing/invalid header is refused even when the JSON body carries a spoofed
      // `instance_id`; the body value can never survive as a verified identity.
      if (instanceId === undefined) {
        throw new ApiHttpError(
          status,
          "invalid_kill_receipt",
          "kill receipt missing verified instance identity header",
          null,
        );
      }
      return { ...validated, instance_id: instanceId };
    },

    async killAll(
      idempotencyKey: string,
      token: string,
      signal?: AbortSignal,
      opts?: KillRequestOptions,
    ): Promise<KillAllApiResult> {
      const extraHeaders =
        opts?.expectInstanceId !== undefined
          ? { "x-cimedic-expect-instance-id": opts.expectInstanceId }
          : undefined;
      const { status, json, instanceId } = await writeWithRetries({
        path: "/v1/kill",
        token,
        idempotencyKey,
        ...(extraHeaders ? { extraHeaders } : {}),
        ...(signal ? { signal } : {}),
      });
      if (status !== 202) {
        throw new ApiHttpError(
          status,
          "invalid_kill_receipt",
          `expected HTTP 202 for global kill, received HTTP ${status}`,
          null,
        );
      }
      const validated = validateKillAllReceipt(json);
      if (!validated) {
        throw new ApiHttpError(status, "invalid_kill_receipt", "invalid global kill receipt payload", null);
      }
      // R28-01 (A1 #1 / A2 #1): same transport-header-only identity rule as the single-Goal kill —
      // a headerless/invalid-header 202 (even with empty goal_ids and a body-spoofed instance_id)
      // is refused on BOTH the initial request and resume retries.
      if (instanceId === undefined) {
        throw new ApiHttpError(
          status,
          "invalid_kill_receipt",
          "global kill receipt missing verified instance identity header",
          null,
        );
      }
      return { ...validated, instance_id: instanceId };
    },

    async probeInstanceId(signal?: AbortSignal): Promise<string | null | undefined> {
      if (signal?.aborted) {
        throw new ApiAbortedError();
      }
      const ac = new AbortController();
      const onParentAbort = () => ac.abort();
      if (signal) {
        signal.addEventListener("abort", onParentAbort, { once: true });
      }
      const timer = setTimeout(() => ac.abort(), readTimeoutMs);
      try {
        let res: HttpFetchResponseLike;
        try {
          res = await fetchFn(`${base}/healthz`, {
            method: "GET",
            signal: ac.signal,
            redirect: "manual",
          });
        } catch {
          if (signal?.aborted) {
            throw new ApiAbortedError();
          }
          return undefined;
        }
        if (res.status === 0 || (res.status >= 300 && res.status < 400)) {
          throw new ApiHttpError(
            res.status,
            "redirect_not_allowed",
            `HTTP ${res.status} redirect refused`,
            null,
          );
        }
        if (res.status === 200) {
          return parseInstanceIdHeader(res.headers) ?? null;
        }
        return undefined;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onParentAbort);
      }
    },

    async getTrace(goalId: string, opts: GetTraceApiOptions, token: string): Promise<Record<string, unknown>> {
      assertValidGoalId(goalId);
      const params: string[] = [];
      if (opts.expectHead !== undefined) params.push(`expect_head=${encodeURIComponent(opts.expectHead)}`);
      if (opts.expectSeq !== undefined) params.push(`expect_seq=${opts.expectSeq}`);
      const qs = params.length > 0 ? `?${params.join("&")}` : "";
      const { json } = await requestOnce({
        method: "GET",
        path: `/v1/goals/${encodeURIComponent(goalId)}/trace${qs}`,
        token,
        timeoutMs: readTimeoutMs,
      });
      return json as Record<string, unknown>;
    },
  };
}

function createFakeApiClient(cfg: FakeApiClientConfig): ApiClient {
  const h = cfg.handler ?? {};
  return {
    submitGoal:
      h.submitGoal ??
      (async () => ({ created: true, goal: { id: "g_01JD0000000000000000000000", state: "classify" } })),
    getGoal:
      h.getGoal ??
      (async (goalId) => ({ id: goalId, state: "classify", size: null, outcome: null, stop_reason: null })),
    getGoalDiagnostics:
      h.getGoalDiagnostics ??
      (async (goalId) => ({ goal_id: goalId, state: "classify", lease: null,
        outbox: { items: [], truncated: false }, timers: { items: [], truncated: false } })),
    getGoalEvents: h.getGoalEvents ?? (async () => ({ events: [], next_after: 0, has_more: false })),
    killGoal:
      h.killGoal ??
      (async () => ({
        accepted: true,
        request_id: "r_01JD0000000000000000000000",
        kill_id: "kill-00000000000000000000000000000000",
      })),
    killAll:
      h.killAll ??
      (async () => ({
        accepted: true,
        request_id: "r_01JD0000000000000000000000",
        kill_id: "kill-00000000000000000000000000000000",
        goal_ids: [],
      })),
    getTrace:
      h.getTrace ??
      (async (goalId) => ({
        goal_id: goalId,
        generated_at: "2026-11-28T00:00:00.000Z",
        chain: {
          ok: true,
          length: 0,
          head: "0".repeat(64),
          head_seq: 1,
          first_bad_seq: null,
          reason: null,
          expected_head: null,
        },
        events: [],
      })),
    ...(h.probeInstanceId ? { probeInstanceId: h.probeInstanceId } : {}),
  };
}

export const ApiClientFactory = createFactory<ApiClient>("ApiClientFactory");

ApiClientFactory.register("http", {
  validate(config: unknown): FieldError[] {
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      return [{ path: "/baseUrl" }];
    }
    const c = config as Record<string, unknown>;
    if (canonicalizeApiUrl(c["baseUrl"]) === null) {
      return [{ path: "/baseUrl" }];
    }
    return [];
  },
  create(config: unknown) {
    return {
      port: createHttpApiClient(config as HttpApiClientConfig),
      dispose: () => undefined,
    };
  },
  exampleConfig: () => ({ baseUrl: "http://127.0.0.1:8787" }),
});

ApiClientFactory.register("fake", {
  validate(config: unknown): FieldError[] {
    if (config !== undefined && (typeof config !== "object" || config === null || Array.isArray(config))) {
      return [{ path: "/handler" }];
    }
    return [];
  },
  create(config: unknown) {
    return {
      port: createFakeApiClient((config ?? {}) as FakeApiClientConfig),
      dispose: () => undefined,
    };
  },
  exampleConfig: () => ({}),
});
