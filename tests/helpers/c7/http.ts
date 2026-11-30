// Real HTTP calls to the loopback control plane plus the contract check every response must pass
// (C1-CON-12, C7-API-13): the status code is declared for the operation in
// `contracts/openapi/v1.yaml`, the `X-Request-Id` header is present (C7-API-01) and a JSON body
// validates against the schema of that operation and status. A violation fails the case at the
// call that observed it. `node:http` is used so that `Host` and `X-Request-Id` can be set freely
// and a client can disconnect at a chosen moment.
import nodeHttp from "node:http";
import { deref, operations, responseSchema } from "../openapi.js";
import { readOpenapi } from "./entries.js";
import { validateSchema } from "./schema.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export interface HttpInit {
  method?: string;
  /** Path with its query string, e.g. `/v1/goals/<id>/events?after=0&limit=100`. */
  path: string;
  /** Bearer token; null or undefined sends no `Authorization` header. */
  token?: string | null;
  idemKey?: string | null;
  headers?: Record<string, string>;
  /** JSON-encoded unless `rawBody` is given. */
  body?: unknown;
  rawBody?: string | Buffer;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Skip the contract check (only for requests that are not control-plane operations). */
  noContractCheck?: boolean;
}

export interface HttpResult {
  method: string;
  path: string;
  status: number;
  headers: Record<string, string>;
  raw: string;
  body: Any;
  durationMs: number;
}

const lower = (headers: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));

export function http(baseUrl: string, init: HttpInit): Promise<HttpResult> {
  const url = new URL(baseUrl);
  const method = (init.method ?? "GET").toUpperCase();
  const headers = lower({ ...(init.headers ?? {}) });
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  if (init.idemKey) headers["idempotency-key"] = init.idemKey;
  const payload = init.rawBody !== undefined ? init.rawBody : init.body === undefined ? undefined : JSON.stringify(init.body);
  if (payload !== undefined && !headers["content-type"]) headers["content-type"] = "application/json";
  if (payload !== undefined && !headers["content-length"]) headers["content-length"] = String(Buffer.byteLength(payload as string));
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const req = nodeHttp.request(
      { host: url.hostname, port: url.port || 80, method, path: init.path, headers, signal: init.signal },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          raw += chunk;
        });
        res.on("end", () => {
          const out: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) out[k] = Array.isArray(v) ? v.join(", ") : (v ?? "");
          let body: Any;
          try {
            body = raw ? JSON.parse(raw) : undefined;
          } catch {
            body = undefined;
          }
          const result: HttpResult = { method, path: init.path, status: res.statusCode ?? 0, headers: out, raw, body, durationMs: Date.now() - started };
          if (init.noContractCheck) {
            resolve(result);
            return;
          }
          contractProblems(result)
            .then((problems) => (problems.length === 0 ? resolve(result) : reject(new Error(`contract violation on ${method} ${templateOf(init.path)}: ${problems.join("; ")}`))))
            .catch(reject);
        });
      },
    );
    req.on("error", reject);
    if (init.timeoutMs) req.setTimeout(init.timeoutMs, () => req.destroy(new Error(`http timeout after ${init.timeoutMs} ms`)));
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

/** The contract's path template for a concrete request path (goal ids become `{id}`). */
export function templateOf(path: string): string {
  const clean = path.split("?")[0];
  // Any segment after /v1/goals/ is the id, including the deliberately malformed ids the
  // negative cases send (they still address the same contract operation).
  const goalPath = /^(\/v1\/goals\/)[^/]+(\/.*)?$/.exec(clean);
  if (goalPath) return `${goalPath[1]}{id}${goalPath[2] ?? ""}`;
  return clean.replace(/g_[0-9A-HJKMNP-TV-Z]{26,}/g, "{id}");
}

let docPromise: Promise<Any> | null = null;
export const openapiDoc = (): Promise<Any> => (docPromise ??= readOpenapi());

/** Every response recorded in this test file (method, template, status) since the module loaded. */
export const RECORDED: Array<{ method: string; template: string; status: number }> = [];

/** Contract problems of one response; empty when the response conforms. */
export async function contractProblems(res: HttpResult): Promise<string[]> {
  const doc = await openapiDoc();
  const template = templateOf(res.path);
  RECORDED.push({ method: res.method, template, status: res.status });
  const op = operations(doc).find((o) => o.method === res.method && o.path === template);
  if (!op) return [`no operation ${res.method} ${template} in contracts/openapi/v1.yaml`];
  const code = String(res.status);
  const declared = Object.keys(op.op.responses ?? {});
  const problems: string[] = [];
  if (!declared.includes(code) && !(declared.includes("default") && Number(code) >= 400)) {
    problems.push(`status ${code} is not declared for ${res.method} ${template} (declared: ${declared.join(", ")})`);
  }
  if (!res.headers["x-request-id"]) problems.push("X-Request-Id header missing");
  const schema = responseSchema(doc, op.op, declared.includes(code) ? code : "default");
  if (schema && res.raw !== "") {
    if (res.body === undefined) problems.push(`body is not JSON: ${res.raw.slice(0, 120)}`);
    else {
      for (const issue of validateSchema(doc, schema, res.body)) problems.push(`body ${issue.path}: ${issue.message}`);
    }
  }
  return problems;
}

/** Declared status codes of an operation in the contract. */
export async function declaredCodes(method: string, template: string): Promise<string[]> {
  const doc = await openapiDoc();
  const op = operations(doc).find((o) => o.method === method && o.path === template);
  if (!op) throw new Error(`no operation ${method} ${template} in the contract`);
  return Object.keys(op.op.responses ?? {});
}

/** The operations of the contract with their `x-min-role` (C7-API-03a reads the roles from the contract). */
export async function operationRoles(): Promise<Array<{ method: string; path: string; role: string }>> {
  const doc = await openapiDoc();
  return operations(doc).map(({ method, path, op }) => ({ method, path, role: String(op["x-min-role"]) }));
}

/** True when the contract's `responses` object for `code` dereferences to the named component. */
export async function responseUsesComponent(method: string, template: string, code: string, componentName: string): Promise<boolean> {
  const doc = await openapiDoc();
  const op = operations(doc).find((o) => o.method === method && o.path === template);
  const res = op ? deref(doc, op.op.responses?.[code]) : null;
  return JSON.stringify(res ?? {}).includes(componentName);
}

/** Asserts the C1-CON-12 error body shape and returns it. */
export function errorOf(res: HttpResult): { code: string; message: string; request_id?: string; kill_id?: string } {
  const error = res.body?.error;
  if (!error || typeof error !== "object") throw new Error(`expected an error body, got: ${res.raw.slice(0, 200)}`);
  const extra = Object.keys(error).filter((k) => !["code", "message", "request_id", "kill_id"].includes(k));
  if (extra.length > 0) throw new Error(`error body has fields outside C1-CON-12: ${extra.join(", ")}`);
  return error;
}
