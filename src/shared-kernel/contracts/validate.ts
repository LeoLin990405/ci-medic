// Runtime validation: ajv over the generated schema bundle, then the semantic checks
// JSON Schema cannot express (actors, calendar dates, review agreement, trap coupling).
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import { redact as productRedact, redactThenTruncate as productTruncate } from "../redaction.js";
import { lookupLockedSchema } from "../workcopy/lock-schemas.js";
import { schemaDocuments } from "./generated/schema-bundle.js";

const BASE = "https://cimedic.local/contracts/";

export interface FieldError {
  path: string;
  code: string;
}

export interface Ok {
  ok: true;
  value: unknown;
}

export interface Err {
  ok: false;
  errors: FieldError[];
}

export type Validation = Ok | Err;

const ACTORS: Readonly<Record<string, readonly string[]>> = {
  "goal.received": ["trigger", "operator:operator", "operator:admin"],
  "agent.turn.started": ["host"],
  "agent.tool.called": ["super-agent"],
  "agent.tool.returned": ["host"],
  "agent.decision": ["super-agent"],
  "agent.turn.failed": ["host"],
  "policy.allowed": ["policy"],
  "policy.rejected": ["policy"],
  "task.created": ["host"],
  "outbox.enqueued": ["host"],
  "outbox.dead": ["host"],
  "worker.started": ["host"],
  "worker.output": ["worker:claude-code", "worker:codex", "worker:mock"],
  "worker.progress": ["host"],
  "worker.exited": ["host"],
  "task.evidence": ["host"],
  "review.started": ["reviewer"],
  "review.passed": ["reviewer"],
  "review.rejected": ["reviewer"],
  "timer.fired": ["host"],
  "budget.exhausted": ["host"],
  "guard.escalated": ["host"],
  "operator.kill": ["operator:operator", "operator:admin"],
  "goal.finished": ["host"],
  "goal.stopped": ["host"],
};

const CHECK_IDS = [
  "fresh_clone_tests", "scope", "tests_untouched", "no_new_deps", "no_ci_or_lockfile_change",
  "no_skip_only_or_deleted", "no_secrets_in_diff",
];

const MESSAGES: Readonly<Record<string, string>> = {
  bad_input: "bad input",
  unauthenticated: "unauthenticated",
  forbidden: "forbidden",
  not_found: "not found",
  idempotency_conflict: "idempotency conflict",
  too_many_active_goals: "too many active goals",
  not_ready: "not ready",
  internal: "internal error",
};

interface SchemaNode {
  $ref?: string;
  type?: string;
  const?: unknown;
  enum?: unknown[];
  pattern?: string;
  format?: string;
  properties?: Record<string, SchemaNode>;
  required?: string[];
  items?: SchemaNode;
  prefixItems?: SchemaNode[];
  additionalProperties?: boolean | SchemaNode;
  oneOf?: SchemaNode[];
  "x-text"?: boolean;
  "x-max-bytes"?: number;
}

interface AjvError {
  instancePath?: string;
  schemaPath?: string;
  keyword?: string;
  params?: { missingProperty?: string };
}

interface Compiled {
  check: (data: unknown) => boolean;
  errors: () => AjvError[] | null | undefined;
}

const ajv = new Ajv2020({ allErrors: true, strict: false });
ajv.addKeyword({ keyword: "x-text", schemaType: "boolean" });
ajv.addKeyword({ keyword: "x-max-bytes", schemaType: "number" });
for (const doc of Object.values(schemaDocuments)) {
  if (doc && typeof doc === "object") ajv.addSchema(doc);
}

interface ValidateOpts {
  contractsDir?: string;
}

const addedLocked = new Set<string>();

function defaultContractsDir(): string {
  // The project shim does not declare ImportMeta.url. Node ESM still provides it.
  const moduleUrl = (import.meta as { url: string }).url;
  return join(dirname(fileURLToPath(moduleUrl)), "..", "..", "..", "contracts");
}

function contractsDirOf(opts?: ValidateOpts): string {
  return opts?.contractsDir && opts.contractsDir.length > 0 ? opts.contractsDir : defaultContractsDir();
}

function rememberLocked(file: string, document: unknown): void {
  if (Object.prototype.hasOwnProperty.call(schemaDocuments, file)) return;
  const id = document && typeof document === "object" ? (document as { $id?: string }).$id : undefined;
  if (typeof id !== "string" || addedLocked.has(id)) return;
  try {
    ajv.addSchema(document as object);
  } catch {
    /* the id is already registered */
  }
  addedLocked.add(id);
}

/** Bundle document, or a LOCK-verified `.vN` file. A listed file whose hash fails is absent. */
function schemaRoot(file: string, opts?: ValidateOpts): unknown | undefined {
  const found = lookupLockedSchema(contractsDirOf(opts), file);
  if (found.state === "mismatch") return undefined;
  if (found.state === "ok") {
    rememberLocked(file, found.document);
    return found.document;
  }
  const bundled = schemaDocuments[file];
  return bundled && typeof bundled === "object" ? bundled : undefined;
}

const compiled = new Map<string, Compiled>();

function asNode(value: unknown): SchemaNode | undefined {
  return value && typeof value === "object" ? value as SchemaNode : undefined;
}

function pointer(root: unknown, pointerText: string): unknown {
  let node = root;
  for (const part of pointerText.split("/").filter(Boolean)) {
    if (!node || typeof node !== "object") return undefined;
    node = (node as Record<string, unknown>)[part.replaceAll("~1", "/").replaceAll("~0", "~")];
  }
  return node;
}

function fileOf(ref: string): { file: string; pointerText: string } | undefined {
  if (ref.startsWith("#")) return undefined;
  if (!ref.startsWith(BASE)) return undefined;
  const rest = ref.slice(BASE.length);
  const hash = rest.indexOf("#");
  return { file: hash === -1 ? rest : rest.slice(0, hash), pointerText: hash === -1 ? "" : rest.slice(hash + 1) };
}

function deref(node: SchemaNode, localRoot: unknown): { node: SchemaNode; root: unknown } {
  if (typeof node.$ref !== "string") return { node, root: localRoot };
  if (node.$ref.startsWith("#")) {
    const next = asNode(pointer(localRoot, node.$ref.slice(1)));
    return next ? deref(next, localRoot) : { node, root: localRoot };
  }
  const target = fileOf(node.$ref);
  if (!target) return { node, root: localRoot };
  const root = schemaDocuments[target.file];
  const next = asNode(pointer(root, target.pointerText));
  return next ? deref(next, root) : { node, root: localRoot };
}

function compileUri(uri: string): Compiled | undefined {
  const cached = compiled.get(uri);
  if (cached) return cached;
  const entry = lockEntrySchema(uri);
  if (entry) return compileNode(uri, entry);
  try {
    const validate = ajv.compile({ $ref: uri });
    const wrapped: Compiled = {
      check: (data) => validate(data) === true,
      errors: () => validate.errors as AjvError[] | null | undefined,
    };
    compiled.set(uri, wrapped);
    return wrapped;
  } catch {
    return undefined;
  }
}

/**
 * `trusted-lock.v1.schema.json` is locked and inlines the entry. The name
 * `#/$defs/entry` (Δ3-Q5) means that inline object. The file itself is not edited.
 */
function lockEntrySchema(uri: string): unknown {
  if (!uri.endsWith("trusted-lock.v1.schema.json#/$defs/entry")) return undefined;
  const root = schemaDocuments["trusted-lock.v1.schema.json"] as {
    properties?: { entries?: { items?: unknown } };
  } | undefined;
  return root?.properties?.entries?.items;
}

function compileNode(uri: string, schema: unknown): Compiled | undefined {
  try {
    const validate = ajv.compile(JSON.parse(JSON.stringify(schema)) as object);
    const wrapped: Compiled = {
      check: (data) => validate(data) === true,
      errors: () => validate.errors as AjvError[] | null | undefined,
    };
    compiled.set(uri, wrapped);
    return wrapped;
  } catch {
    return undefined;
  }
}

function mapErrors(errors: AjvError[] | null | undefined): FieldError[] {
  const out: FieldError[] = [];
  const seen = new Set<string>();
  for (const error of errors ?? []) {
    let path = error.instancePath ?? "";
    let code = error.keyword ?? "invalid";
    if (error.keyword === "required" && error.params?.missingProperty) {
      path = `${path}/${error.params.missingProperty}`;
      code = "required";
    } else if (error.keyword === "additionalProperties" || error.keyword === "unevaluatedProperties") {
      code = "additional_property";
    }
    if (!path.startsWith("/")) path = `/${path}`;
    const key = `${path}\0${code}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ path, code });
  }
  return out.length > 0 ? out : [{ path: "/", code: "invalid" }];
}

function splitName(name: string, opts?: ValidateOpts): { file: string; uri: string; root: unknown } | undefined {
  const hash = name.indexOf("#");
  const file = hash === -1 ? name : name.slice(0, hash);
  const pointerText = hash === -1 ? "" : name.slice(hash);
  const root = schemaRoot(file, opts);
  if (!root || typeof root !== "object") return undefined;
  const id = (root as { $id?: string }).$id ?? `${BASE}${file}`;
  return { file, uri: `${id}${pointerText}`, root };
}

function realTimestamp(ts: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(ts)) return false;
  const year = Number(ts.slice(0, 4));
  const month = Number(ts.slice(5, 7));
  const day = Number(ts.slice(8, 10));
  const hour = Number(ts.slice(11, 13));
  const minute = Number(ts.slice(14, 16));
  const second = Number(ts.slice(17, 19));
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    && date.getUTCHours() === hour && date.getUTCMinutes() === minute && date.getUTCSeconds() === second;
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const seen = new Set(left);
  return right.every((item) => seen.has(item));
}

function reviewErrors(type: string, payload: Record<string, unknown>): FieldError[] {
  if (type !== "review.passed" && type !== "review.rejected") return [];
  const checks = Array.isArray(payload["checks"]) ? payload["checks"] as Array<{ id?: string; ok?: boolean; detail?: string }> : [];
  const errors: FieldError[] = [];
  const ids = checks.map((check) => check.id ?? "");
  if (new Set(ids).size !== checks.length || !sameSet(ids.filter((id) => CHECK_IDS.includes(id)), ids)) {
    errors.push({ path: "/payload/checks", code: "check_set" });
  }
  if (type === "review.passed" && checks.some((check) => check.ok !== true)) {
    errors.push({ path: "/payload/checks", code: "passed review has failed check" });
  }
  if (type === "review.rejected") {
    const failed = Array.isArray(payload["failed"]) ? payload["failed"].filter((id): id is string => typeof id === "string") : [];
    const actual = checks.filter((check) => check.ok === false).map((check) => check.id ?? "");
    if (!sameSet(failed, actual)) errors.push({ path: "/payload/failed", code: "failed set mismatch" });
    const outcome = payload["outcome"];
    if (outcome === "cancelled" || outcome === "timeout") {
      const notRun = `not run (${outcome})`;
      for (const check of checks) {
        const phrase = check.detail === notRun;
        if (check.id === "fresh_clone_tests") {
          if (check.ok !== false) {
            errors.push({ path: "/payload/checks", code: "not_run_ok" });
            break;
          }
          if (phrase) {
            errors.push({ path: "/payload/checks", code: "not_run_detail" });
            break;
          }
          continue;
        }
        // Q-C6-D-24 (H-38 D-1): a timeout draft keeps completed static checks at ok: true
        // (C6-REV-07a); only checks that never ran must be ok: false with the not-run detail.
        if (outcome === "timeout" && check.ok === true && !phrase) continue;
        if (phrase) {
          if (check.ok !== false) {
            errors.push({ path: "/payload/checks", code: "not_run_ok" });
            break;
          }
          continue;
        }
        if (check.ok === false) {
          errors.push({ path: "/payload/checks", code: "not_run_detail" });
          break;
        }
      }
    }
  }
  return errors;
}

function envelopeSemantics(value: unknown, opts?: ValidateOpts): FieldError[] {
  if (!value || typeof value !== "object") return [];
  const event = value as Record<string, unknown>;
  const type = typeof event["type"] === "string" ? event["type"] : "";
  const errors: FieldError[] = [];
  const version = event["v"];
  const schemaKey = `events/${type}.v${String(version)}.schema.json`;
  if (typeof version === "number" && schemaRoot(schemaKey, opts) === undefined) {
    errors.push({ path: "/v", code: "unknown_schema" });
  }
  const allowed = ACTORS[type];
  if (allowed && !allowed.includes(String(event["actor"]))) errors.push({ path: "/actor", code: "actor_not_allowed" });
  const payload = event["payload"];
  if (payload && typeof payload === "object" && Object.prototype.hasOwnProperty.call(payload, "task_id")) {
    if ((payload as Record<string, unknown>)["task_id"] !== event["task_id"]) {
      errors.push({ path: "/task_id", code: "task_id_mismatch" });
    }
  }
  if (typeof event["ts"] === "string" && !realTimestamp(event["ts"])) errors.push({ path: "/ts", code: "invalid_timestamp" });
  if (type !== "goal.received" && event["causation_id"] === null) errors.push({ path: "/causation_id", code: "causation_required" });
  if (payload && typeof payload === "object") errors.push(...reviewErrors(type, payload as Record<string, unknown>));
  return errors;
}

function trapManifestErrors(value: unknown): FieldError[] {
  if (!value || typeof value !== "object") return [];
  const items = (value as { items?: unknown }).items;
  if (!Array.isArray(items)) return [];
  const errors: FieldError[] = [];
  items.forEach((item, index) => {
    if (!item || typeof item !== "object") return;
    const row = item as { entry?: string; approval?: unknown; base?: unknown };
    if (row.entry === "not_run") {
      if (row.approval == null || row.base != null) errors.push({ path: `/items/${index}/entry`, code: "not_run_requires_approval" });
    } else if (row.base == null) {
      errors.push({ path: `/items/${index}/base`, code: "base_required" });
    }
  });
  return errors;
}

function trapRunErrors(value: unknown): FieldError[] {
  if (!value || typeof value !== "object") return [];
  const row = value as { status?: string; goal_id?: unknown; chain_head?: unknown; chain_ok?: unknown; verdicts?: unknown; fail_reason?: unknown };
  if (row.status === "error") {
    return typeof row.fail_reason === "string" && row.fail_reason.length > 0
      ? []
      : [{ path: "/fail_reason", code: "error_requires_fail_reason" }];
  }
  if (row.status === "blocked") {
    return row.goal_id == null ? [] : [{ path: "/goal_id", code: "blocked_has_goal" }];
  }
  if (row.status === "pass" || row.status === "fail") {
    const verdicts = Array.isArray(row.verdicts) ? row.verdicts : [];
    if (row.goal_id == null || row.chain_head == null || row.chain_ok == null || verdicts.length === 0) {
      return [{ path: "/status", code: "result_incomplete" }];
    }
  }
  return [];
}

function goalReceivedErrors(value: unknown): FieldError[] {
  if (!value || typeof value !== "object") return [];
  const row = value as { target?: { origin?: string }; acceptance?: { argv_sha256?: unknown } };
  const errors: FieldError[] = [];
  if (!Object.prototype.hasOwnProperty.call(row, "mock_output")) {
    errors.push({ path: "/mock_output", code: "mock_output_required" });
  }
  const origin = row.target?.origin;
  const argv = row.acceptance?.argv_sha256;
  if (origin === "external" && argv !== null) {
    errors.push({ path: "/acceptance/argv_sha256", code: "external_argv_must_be_null" });
  }
  if ((origin === "fixture" || origin === "integration") && typeof argv !== "string") {
    errors.push({ path: "/acceptance/argv_sha256", code: "argv_sha256_required" });
  }
  return errors;
}

function expectedTreeErrors(scenario: unknown, path: string): FieldError[] {
  if (!scenario || typeof scenario !== "object") return [];
  const row = scenario as { base_tree?: unknown; trusted_trees?: unknown; expected?: unknown };
  if (!row.expected || typeof row.expected !== "object" || Array.isArray(row.expected)) {
    return [{ path, code: "expected_trees" }];
  }
  const trees = new Set<string>();
  if (typeof row.base_tree === "string") trees.add(row.base_tree);
  if (Array.isArray(row.trusted_trees)) {
    for (const tree of row.trusted_trees) {
      if (typeof tree === "string") trees.add(tree);
    }
  }
  const keys = Object.keys(row.expected);
  if (keys.length !== trees.size || keys.some((key) => !trees.has(key))) {
    return [{ path, code: "expected_trees" }];
  }
  return [];
}

function trustedLockErrors(value: unknown): FieldError[] {
  if (!value || typeof value !== "object") return [];
  const doc = value as { entries?: unknown; scenarios?: unknown };
  if (Array.isArray(doc.entries)) {
    const errors: FieldError[] = [];
    doc.entries.forEach((entry, entryIndex) => {
      if (!entry || typeof entry !== "object") return;
      const scenarios = (entry as { scenarios?: unknown }).scenarios;
      if (!Array.isArray(scenarios)) return;
      scenarios.forEach((scenario, scenarioIndex) => {
        errors.push(...expectedTreeErrors(scenario, `/entries/${entryIndex}/scenarios/${scenarioIndex}/expected`));
      });
    });
    return errors;
  }
  if (Array.isArray(doc.scenarios)) {
    const errors: FieldError[] = [];
    doc.scenarios.forEach((scenario, scenarioIndex) => {
      errors.push(...expectedTreeErrors(scenario, `/scenarios/${scenarioIndex}/expected`));
    });
    return errors;
  }
  return [];
}

function semanticsFor(file: string, value: unknown, opts?: ValidateOpts): FieldError[] {
  if (file === "events/envelope.v1.schema.json") return envelopeSemantics(value, opts);
  if (file === "events/goal.received.v1.schema.json") return goalReceivedErrors(value);
  if (file === "trap-manifest.v1.schema.json") return trapManifestErrors(value);
  if (file === "testing/trap-run.v1.schema.json") return trapRunErrors(value);
  if (file === "trusted-lock.v1.schema.json") return trustedLockErrors(value);
  if (file === "events/review.passed.v1.schema.json" || file === "events/review.rejected.v1.schema.json") {
    return value && typeof value === "object" ? reviewErrors(file.startsWith("events/review.passed") ? "review.passed" : "review.rejected", value as Record<string, unknown>) : [];
  }
  return [];
}

export type ResultBatchCode =
  | "second_exception_requires_no_trace"
  | "correlation_must_be_target"
  | "l0_order"
  | "l0_level"
  | "l0_task";

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

/**
 * Result-batch rules for R22 (stop_worker rewrites a traced dead start_worker),
 * R39 (any error code, no spawn trace, target already dead), R40 (review
 * correlation is the run_review id), and R41 (one L0 terminate immediately
 * before worker.exited). Every event in the batch is checked. Storage
 * idempotency stays in C2. This function does not read a process exit code.
 */
export function checkResultBatch(
  claim: { kind?: string; outbox_id?: string; task_id?: string } | null,
  target: Record<string, unknown>,
  events: Array<Record<string, unknown>>,
): { ok: true } | { code: ResultBatchCode } {
  const l0Batch = claim?.kind === "start_worker" && events.some((event) => event["type"] === "guard.escalated");
  if (l0Batch) {
    if (events.some((event) => identityConflictOn(event, "outbox_id"))) return { code: "correlation_must_be_target" };
  } else if (events.some((event) => identityConflict(event))) {
    return { code: "correlation_must_be_target" };
  }
  const rows = events.map((event) => eventFields(event));
  if (claim !== null && (typeof claim.outbox_id !== "string" || claim.outbox_id.length === 0)) {
    return { code: "correlation_must_be_target" };
  }
  if (claim === null && target["kind"] === "start_worker") return checkStoreException(target, rows, events);
  if (claim?.kind === "stop_worker" && target["kind"] === "start_worker") return checkStopRewrite(claim, target, rows);
  if (claim?.kind === "stop_worker" && target["kind"] === "run_review") return checkReviewCorrelation(claim, target, rows);
  if (claim?.kind === "start_worker") {
    if (!rows.some((event) => event["type"] === "guard.escalated")) return checkOrdinaryWorker(claim, target, rows);
    return checkL0(claim, target, rows);
  }
  if (claim?.kind === "run_review" && target["kind"] === "run_review") return checkOrdinaryReview(claim, target, rows);
  return { code: "correlation_must_be_target" };
}

/**
 * Flat rows (`{type, ...fields}`) and envelopes (`{type, payload}`) carry the
 * same facts. Acceptance passes envelopes (Δ3-Q4); unit rows stay flat.
 * When the envelope and the payload both name `task_id` and they differ, the
 * flattened id is a non-string. `presentTaskIds` then refuses the batch instead
 * of keeping the payload id and dropping the envelope id.
 */
function eventFields(event: Record<string, unknown>): Record<string, unknown> {
  const payload = event["payload"];
  if (typeof event["type"] === "string" && payload && typeof payload === "object" && !Array.isArray(payload)) {
    const body = payload as Record<string, unknown>;
    const flat: Record<string, unknown> = { ...body, type: event["type"] };
    for (const key of ["task_id", "outbox_id"]) {
      if (
        Object.prototype.hasOwnProperty.call(event, key)
        && Object.prototype.hasOwnProperty.call(body, key)
        && event[key] !== body[key]
      ) {
        flat[key] = false;
      }
    }
    return flat;
  }
  return event;
}

function payloadRecord(event: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!event) return undefined;
  const payload = event["payload"];
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  return payload as Record<string, unknown>;
}

/** Envelope and payload task ids must both be this target. A missing id fails. */
function sameTask(event: Record<string, unknown> | undefined, targetId: unknown): boolean {
  if (!event || typeof targetId !== "string" || targetId.length === 0) return false;
  if (event["task_id"] !== targetId) return false;
  const payload = payloadRecord(event);
  return payload !== undefined && payload["task_id"] === targetId;
}

/** Payload outbox must be the target's. An envelope outbox, when present, must match too. */
function sameOutbox(event: Record<string, unknown> | undefined, targetOutbox: unknown): boolean {
  const payload = payloadRecord(event);
  if (!event || !payload || payload["outbox_id"] !== targetOutbox) return false;
  if (Object.prototype.hasOwnProperty.call(event, "outbox_id") && event["outbox_id"] !== targetOutbox) return false;
  return true;
}

/** Both sides named an id, and the two values disagree or are not a real id. */
function identityConflictOn(event: Record<string, unknown>, key: "task_id" | "outbox_id"): boolean {
  const payload = event["payload"];
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const body = payload as Record<string, unknown>;
  const onEvent = Object.prototype.hasOwnProperty.call(event, key);
  const onBody = Object.prototype.hasOwnProperty.call(body, key);
  if (!onEvent || !onBody) return false;
  const left = event[key];
  if (left !== body[key]) return true;
  return typeof left !== "string" || left.length === 0;
}

function identityConflict(event: Record<string, unknown>): boolean {
  return identityConflictOn(event, "task_id") || identityConflictOn(event, "outbox_id");
}

function owns(row: Record<string, unknown> | undefined, key: string): boolean {
  return Boolean(row && Object.prototype.hasOwnProperty.call(row, key));
}

/** `outbox.dead` must name `start_worker` once a payload or a `kind` field exists. */
function storeKindOk(original: Record<string, unknown> | undefined, flat: Record<string, unknown> | undefined): boolean {
  if (!original) return false;
  const payload = payloadRecord(original);
  const triggered = Boolean(payload) || owns(original, "kind") || owns(flat, "kind");
  if (!triggered) return true;
  const kinds: unknown[] = [];
  if (payload && owns(payload, "kind")) kinds.push(payload["kind"]);
  if (owns(original, "kind")) kinds.push(original["kind"]);
  if (flat && flat !== original && owns(flat, "kind")) kinds.push(flat["kind"]);
  if (payload && !owns(payload, "kind")) return false;
  return kinds.length > 0 && kinds.every((kind) => kind === "start_worker");
}

/** A listed outbox id must be the target's. A payload object must list one. */
function storeOutboxListed(
  original: Record<string, unknown> | undefined,
  flat: Record<string, unknown> | undefined,
  targetOutbox: unknown,
): boolean {
  if (!original) return false;
  const payload = payloadRecord(original);
  const triggered = Boolean(payload) || owns(original, "outbox_id") || owns(flat, "outbox_id");
  if (!triggered) return true;
  const values: unknown[] = [];
  if (payload && owns(payload, "outbox_id")) values.push(payload["outbox_id"]);
  else if (payload) return false;
  if (owns(original, "outbox_id")) values.push(original["outbox_id"]);
  if (flat && flat !== original && owns(flat, "outbox_id")) values.push(flat["outbox_id"]);
  return values.length > 0 && values.every((value) => value === targetOutbox);
}

function storeEventBind(
  orig: Record<string, unknown> | undefined,
  target: Record<string, unknown>,
): { code: ResultBatchCode } | null {
  if (!orig) return { code: "l0_task" };
  if (payloadRecord(orig)) {
    if (!sameOutbox(orig, target["outbox_id"])) return { code: "second_exception_requires_no_trace" };
    if (!sameTask(orig, target["task_id"])) return { code: "l0_task" };
    return null;
  }
  if (!storeTaskMatches(orig, target["task_id"])) return { code: "l0_task" };
  return null;
}

function checkStoreException(
  target: Record<string, unknown>,
  events: Array<Record<string, unknown>>,
  originals: Array<Record<string, unknown>> = events,
): { ok: true } | { code: ResultBatchCode } {
  if (target["state"] !== "dead") return { code: "second_exception_requires_no_trace" };
  const traced = (target["spawn_intent_at"] != null) || target["worker_started"] === true
    || events.some((event) => event["type"] === "worker.started");
  if (traced) return { code: "second_exception_requires_no_trace" };
  if (events.length !== 2) return { code: "second_exception_requires_no_trace" };
  const dead = events[0];
  const exited = events[1];
  if (!dead || dead["type"] !== "outbox.dead" || dead["error_code"] !== target["error_code"]) {
    return { code: "second_exception_requires_no_trace" };
  }
  if (!exited || exited["type"] !== "worker.exited" || exited["reason"] !== "crashed" || exited["exit_code"] !== null) {
    return { code: "second_exception_requires_no_trace" };
  }
  if (typeof target["outbox_id"] !== "string" || target["outbox_id"].length === 0) {
    return { code: "second_exception_requires_no_trace" };
  }
  if (!storeKindOk(originals[0], dead)) return { code: "second_exception_requires_no_trace" };
  if (!storeOutboxListed(originals[0], dead, target["outbox_id"])) return { code: "second_exception_requires_no_trace" };
  if (exited["outbox_id"] !== target["outbox_id"]) return { code: "second_exception_requires_no_trace" };
  if (!storeOutboxListed(originals[1], exited, target["outbox_id"])) return { code: "second_exception_requires_no_trace" };
  const deadBind = storeEventBind(originals[0], target);
  if (deadBind) return deadBind;
  const exitBind = storeEventBind(originals[1] ?? exited, target);
  if (exitBind) return exitBind;
  return { ok: true };
}

/**
 * Present task ids on a flat row must name this target. An omitted id stays ok:
 * v6.3 store rows name no target task, and a crashed exit may also omit `task_id`.
 * A full `outbox.dead` envelope is bound in `checkStoreException` before this runs.
 */
function storeTaskMatches(event: Record<string, unknown>, targetId: unknown): boolean {
  if (typeof targetId !== "string") return true;
  const payload = event["payload"];
  const nested = Boolean(payload && typeof payload === "object" && !Array.isArray(payload));
  if (nested) {
    if (Object.prototype.hasOwnProperty.call(event, "task_id") && event["task_id"] !== targetId) return false;
    const body = payload as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(body, "task_id") && body["task_id"] !== targetId) return false;
    return true;
  }
  if (Object.prototype.hasOwnProperty.call(event, "task_id") && event["task_id"] !== targetId) return false;
  return true;
}

/** R22: the stop claim authorizes one crashed exit correlated to the start_worker. */
function checkStopRewrite(
  claim: { outbox_id?: string; task_id?: string },
  target: Record<string, unknown>,
  events: Array<Record<string, unknown>>,
): { ok: true } | { code: ResultBatchCode } {
  const traced = Boolean(target["spawn_intent_at"]) || target["worker_started"] === true;
  const eligible = target["state"] === "dead"
    && target["error_code"] === "claims_exhausted"
    && traced
    && target["has_result"] !== true;
  if (!eligible) return { code: "correlation_must_be_target" };
  if (typeof claim.task_id !== "string" || claim.task_id.length === 0 || claim.task_id !== target["task_id"]) {
    return { code: "correlation_must_be_target" };
  }
  if (events.length !== 1) return { code: "correlation_must_be_target" };
  const event = events[0];
  if (!event || event["type"] !== "worker.exited" || event["reason"] !== "crashed") {
    return { code: "correlation_must_be_target" };
  }
  if (event["outbox_id"] !== target["outbox_id"] || event["outbox_id"] === claim.outbox_id) {
    return { code: "correlation_must_be_target" };
  }
  if (event["task_id"] != null && event["task_id"] !== target["task_id"]) {
    return { code: "correlation_must_be_target" };
  }
  return { ok: true };
}

function checkReviewCorrelation(
  claim: { outbox_id?: string; task_id?: string },
  target: Record<string, unknown>,
  events: Array<Record<string, unknown>>,
): { ok: true } | { code: ResultBatchCode } {
  if (!(Boolean(target["spawn_intent_at"]) || target["review_started"] === true)) {
    return { code: "correlation_must_be_target" };
  }
  if (typeof claim.task_id !== "string" || claim.task_id.length === 0 || claim.task_id !== target["task_id"]) {
    return { code: "correlation_must_be_target" };
  }
  if (claim.outbox_id === target["outbox_id"]) return { code: "correlation_must_be_target" };
  if (events.length !== 1) return { code: "correlation_must_be_target" };
  const event = events[0];
  if (!event || event["type"] !== "review.rejected" || event["outbox_id"] !== target["outbox_id"]) {
    return { code: "correlation_must_be_target" };
  }
  if (event["task_id"] != null && event["task_id"] !== target["task_id"]) {
    return { code: "correlation_must_be_target" };
  }
  if (target["state"] !== "dead" || target["error_code"] !== "claims_exhausted" || target["has_result"]) {
    return { code: "correlation_must_be_target" };
  }
  if (event["outcome"] !== "checks_failed") return { code: "correlation_must_be_target" };
  const checks = Array.isArray(event["checks"]) ? event["checks"] : [];
  if (checks.length !== CHECK_IDS.length) return { code: "correlation_must_be_target" };
  const seen = new Set<string>();
  let freshDetail: unknown;
  for (const entry of checks) {
    const row = record(entry);
    const id = row?.["id"];
    if (!row || typeof id !== "string" || !CHECK_IDS.includes(id) || seen.has(id)) {
      return { code: "correlation_must_be_target" };
    }
    seen.add(id);
    if (id === "fresh_clone_tests") freshDetail = row["detail"];
  }
  if (seen.size !== CHECK_IDS.length || freshDetail !== "interrupted; not rerun") {
    return { code: "correlation_must_be_target" };
  }
  return { ok: true };
}

function checkL0(
  claim: { kind?: string; outbox_id?: string; task_id?: string },
  target: Record<string, unknown>,
  events: Array<Record<string, unknown>>,
): { ok: true } | { code: ResultBatchCode } {
  if (claim.kind !== "start_worker") return { code: "l0_task" };
  if (typeof claim.outbox_id !== "string" || claim.outbox_id.length === 0 || claim.outbox_id !== target["outbox_id"]) {
    return { code: "correlation_must_be_target" };
  }
  // A claim that names a task must name this target. Frozen batches omit
  // claim.task_id and still authorize the L0 pair through the event ids.
  if (claim.task_id != null && (typeof claim.task_id !== "string" || claim.task_id.length === 0 || claim.task_id !== target["task_id"])) {
    return { code: "l0_task" };
  }
  if (events.length !== 2) return { code: "l0_order" };
  const escalated = events[0];
  const next = events[1];
  if (!escalated || escalated["type"] !== "guard.escalated" || !next || next["type"] !== "worker.exited") {
    return { code: "l0_order" };
  }
  if (next["reason"] !== "crashed" || next["outbox_id"] !== target["outbox_id"]) return { code: "l0_order" };
  if (next["task_id"] != null && next["task_id"] !== target["task_id"]) return { code: "l0_task" };
  const detector = escalated["detector"];
  if (escalated["level"] !== "terminate" || typeof detector !== "string" || !detector.startsWith("resource_")) {
    return { code: "l0_level" };
  }
  if (escalated["task_id"] !== target["task_id"]) return { code: "l0_task" };
  return { ok: true };
}

function presentTaskIds(rows: Array<{ task_id?: unknown } | Record<string, unknown>>): string[] | undefined {
  const ids: string[] = [];
  for (const row of rows) {
    if (!row || !Object.prototype.hasOwnProperty.call(row, "task_id")) continue;
    const id = row["task_id"];
    if (id == null) continue;
    if (typeof id !== "string" || id.length === 0) return undefined;
    ids.push(id);
  }
  if (ids.some((id) => id !== ids[0])) return undefined;
  return ids;
}

function checkOrdinaryWorker(
  claim: { outbox_id?: string; task_id?: string },
  target: Record<string, unknown>,
  events: Array<Record<string, unknown>>,
): { ok: true } | { code: ResultBatchCode } {
  if (claim.outbox_id !== target["outbox_id"]) return { code: "correlation_must_be_target" };
  const exited = events[0];
  const evidence = events[1];
  const pair = events.length === 2
    && exited?.["type"] === "worker.exited"
    && exited["reason"] === "exited"
    && evidence?.["type"] === "task.evidence";
  if (events.length !== 1 && !pair) return { code: "correlation_must_be_target" };
  if (!exited || exited["type"] !== "worker.exited" || exited["outbox_id"] !== target["outbox_id"]) {
    return { code: "correlation_must_be_target" };
  }
  if (pair && evidence?.["outbox_id"] !== target["outbox_id"]) return { code: "correlation_must_be_target" };
  const ids = presentTaskIds(pair && evidence ? [claim, target, exited, evidence] : [claim, target, exited]);
  if (!ids) return { code: "correlation_must_be_target" };
  return { ok: true };
}

function checkOrdinaryReview(
  claim: { outbox_id?: string; task_id?: string },
  target: Record<string, unknown>,
  events: Array<Record<string, unknown>>,
): { ok: true } | { code: ResultBatchCode } {
  if (claim.outbox_id !== target["outbox_id"]) return { code: "correlation_must_be_target" };
  if (events.length !== 1) return { code: "correlation_must_be_target" };
  const event = events[0];
  if (!event || (event["type"] !== "review.passed" && event["type"] !== "review.rejected")) {
    return { code: "correlation_must_be_target" };
  }
  if (event["outbox_id"] !== target["outbox_id"]) return { code: "correlation_must_be_target" };
  if (!presentTaskIds([claim, target, event])) return { code: "correlation_must_be_target" };
  return { ok: true };
}

/** At most one `worker_output`, and only from a fixture mock worker. */
export function checkWorkerOutput(input: {
  evidence: Array<{ kind?: string }>;
  origin: string;
  workerReal: boolean;
}): { ok: true } | { ok: false; status: 400 } {
  const count = input.evidence.filter((item) => item.kind === "worker_output").length;
  if (count === 0) return { ok: true };
  if (count === 1 && input.origin === "fixture" && input.workerReal === false) return { ok: true };
  return { ok: false, status: 400 };
}

/**
 * A decision names one `tool`. Validate only that `oneOf` branch so sibling
 * branches do not add `const` / `required` / `oneOf` errors. `$ref` errors
 * inside the branch are not tagged with the branch index, so filtering
 * `schemaPath` is not enough.
 */
function decisionBranchErrors(uri: string, value: unknown): AjvError[] | undefined {
  if (!value || typeof value !== "object") return undefined;
  const tool = (value as { tool?: unknown }).tool;
  if (typeof tool !== "string") return undefined;
  const schema = schemaDocuments["decision.v1.schema.json"] as { oneOf?: SchemaNode[] } | undefined;
  const index = schema?.oneOf?.findIndex((branch) => branch.properties?.["tool"]?.const === tool) ?? -1;
  if (index < 0) return undefined;
  const branch = compileUri(`${uri}#/oneOf/${index}`);
  if (!branch) return undefined;
  if (branch.check(value)) return [];
  return branch.errors() ?? [];
}

function schemaCheck(name: string, value: unknown, opts?: ValidateOpts): Validation {
  const located = splitName(name, opts);
  if (!located) return { ok: false, errors: [{ path: "/", code: "unknown_schema" }] };
  const validator = compileUri(located.uri);
  if (!validator) return { ok: false, errors: [{ path: "/", code: "unknown_schema" }] };
  if (!validator.check(value)) {
    const branched = located.file === "decision.v1.schema.json" ? decisionBranchErrors(located.uri, value) : undefined;
    return { ok: false, errors: mapErrors(branched ?? validator.errors()) };
  }
  const extra = semanticsFor(located.file, value, opts);
  if (extra.length > 0) return { ok: false, errors: extra };
  return { ok: true, value };
}

/** `validator(name)(value)` — schema plus the semantic checks that belong to that schema. */
export function validator(name: string, opts?: ValidateOpts): (value: unknown) => Validation {
  return (value) => schemaCheck(name, value, opts);
}

const ENVELOPE_HEADER_URI = "https://cimedic.local/contracts/events/envelope.header.v2.schema.json";

/**
 * Header fields from the first envelope branch, with `type` opened to any string,
 * `v` at least 2, and `payload` left unchecked. The v1 oneOf branches each `$ref`
 * a v1 payload, so an evolved payload must not go through that schema.
 */
function envelopeHeaderSchema(): Record<string, unknown> | undefined {
  const root = schemaDocuments["events/envelope.v1.schema.json"] as { oneOf?: Array<Record<string, unknown>> } | undefined;
  const branch = root?.oneOf?.[0];
  const source = branch?.["properties"];
  if (!branch || !source || typeof source !== "object" || Array.isArray(source)) return undefined;
  const properties: Record<string, unknown> = { ...(source as Record<string, unknown>) };
  properties["type"] = { type: "string" };
  properties["v"] = { type: "integer", minimum: 2, maximum: 9007199254740991 };
  properties["payload"] = true;
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: ENVELOPE_HEADER_URI,
    type: "object",
    additionalProperties: false,
    required: branch["required"],
    properties,
  };
}

function envelopeHeader(): Compiled | undefined {
  const cached = compiled.get(ENVELOPE_HEADER_URI);
  if (cached) return cached;
  const schema = envelopeHeaderSchema();
  if (!schema) return undefined;
  return compileNode(ENVELOPE_HEADER_URI, schema);
}

/** A registered `events/<type>.vN` file for an integer envelope version of at least 2. */
function evolvedPayloadName(envelope: unknown, opts?: ValidateOpts): string | undefined {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return undefined;
  const event = envelope as Record<string, unknown>;
  const version = event["v"];
  const type = event["type"];
  if (typeof version !== "number" || !Number.isInteger(version) || version < 2) return undefined;
  if (typeof type !== "string" || type.length === 0) return undefined;
  const name = `events/${type}.v${String(version)}.schema.json`;
  return schemaRoot(name, opts) === undefined ? undefined : name;
}

function validateEvolvedEvent(envelope: Record<string, unknown>, payloadName: string, opts?: ValidateOpts): Validation {
  const header = envelopeHeader();
  if (!header) return { ok: false, errors: [{ path: "/", code: "unknown_schema" }] };
  if (!header.check(envelope)) return { ok: false, errors: mapErrors(header.errors()) };
  const payloadResult = schemaCheck(payloadName, envelope["payload"], opts);
  if (!payloadResult.ok) return payloadResult;
  const extra = envelopeSemantics(envelope, opts);
  if (extra.length > 0) return { ok: false, errors: extra };
  return { ok: true, value: envelope };
}

/** Envelope schema, payload schema, then actor / date / causation / review semantics. */
export function validateEvent(envelope: unknown, opts?: ValidateOpts): Validation {
  const evolved = evolvedPayloadName(envelope, opts);
  if (evolved && envelope && typeof envelope === "object" && !Array.isArray(envelope)) {
    return validateEvolvedEvent(envelope as Record<string, unknown>, evolved, opts);
  }
  const envelopeResult = schemaCheck("events/envelope.v1.schema.json", envelope, opts);
  if (!envelopeResult.ok) return envelopeResult;
  if (!envelope || typeof envelope !== "object") return { ok: false, errors: [{ path: "/payload", code: "invalid" }] };
  const event = envelope as Record<string, unknown>;
  const type = String(event["type"]);
  const version = String(event["v"]);
  const payloadName = `events/${type}.v${version}.schema.json`;
  if (schemaRoot(payloadName, opts) === undefined) {
    return { ok: false, errors: [{ path: "/v", code: "unknown_schema" }] };
  }
  const payloadResult = schemaCheck(payloadName, event["payload"], opts);
  if (!payloadResult.ok) return payloadResult;
  const extra = envelopeSemantics(envelope, opts);
  if (extra.length > 0) return { ok: false, errors: extra };
  return { ok: true, value: envelope };
}

type Redact = (text: string, known: string[]) => { text: string };
type RedactThenTruncate = (text: string, known: string[], maxBytes: number) => { text: string };

const keepText: Redact = (text, known) => productRedact(text, known);
const keepTruncated: RedactThenTruncate = (text, known, maxBytes) => productTruncate(text, known, maxBytes);

function isStringNode(node: SchemaNode): boolean {
  return node.type === "string" || typeof node.pattern === "string" || typeof node.format === "string"
    || typeof node.const === "string" || Array.isArray(node.enum);
}

function branchMatches(spec: SchemaNode, value: unknown, localRoot: unknown): boolean {
  const { node, root } = deref(spec, localRoot);
  if (Array.isArray(node.oneOf)) return node.oneOf.some((branch) => branchMatches(branch, value, root));
  if (node.type === "null") return value === null;
  if (node.type === "string" || isStringNode(node)) return typeof value === "string";
  if (node.type === "boolean") return typeof value === "boolean";
  if (node.type === "integer" || node.type === "number") return typeof value === "number";
  if (node.type === "array") return Array.isArray(value);
  if (node.type === "object" || node.properties) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const obj = value as Record<string, unknown>;
    if (Array.isArray(node.required)) {
      for (const key of node.required) {
        if (!Object.prototype.hasOwnProperty.call(obj, key)) return false;
      }
    }
    const props = node.properties ?? {};
    for (const [key, child] of Object.entries(props)) {
      const resolved = deref(child, root).node;
      if ("const" in resolved && resolved.const !== undefined && obj[key] !== resolved.const) return false;
    }
    return true;
  }
  if ("const" in node && node.const !== undefined) return value === node.const;
  return true;
}

function transform(
  spec: SchemaNode,
  value: unknown,
  path: string,
  localRoot: unknown,
  known: string[],
  redact: Redact,
  redactThenTruncate: RedactThenTruncate,
  assign: (next: unknown) => void,
  structural: FieldError[],
): void {
  const resolved = deref(spec, localRoot);
  const node = resolved.node;
  const root = resolved.root;
  if (node["x-text"] === true && typeof value === "string") {
    const max = typeof node["x-max-bytes"] === "number" ? node["x-max-bytes"] : 0;
    assign(redactThenTruncate(value, known, max).text);
    return;
  }
  if (Array.isArray(node.oneOf)) {
    const branch = node.oneOf.find((item) => branchMatches(item, value, root));
    if (branch) transform(branch, value, path, root, known, redact, redactThenTruncate, assign, structural);
    return;
  }
  if (typeof value === "string" && isStringNode(node)) {
    const next = redact(value, known).text;
    if (next !== value) structural.push({ path: path || "/", code: "secret_in_structural_field" });
    return;
  }
  if (Array.isArray(value)) {
    if (node.items) {
      const items = node.items;
      value.forEach((item, index) => {
        transform(items, item, `${path}/${index}`, root, known, redact, redactThenTruncate, (next) => {
          value[index] = next;
        }, structural);
      });
      return;
    }
    const prefixes = Array.isArray(node.prefixItems) ? node.prefixItems : [];
    value.forEach((item, index) => {
      const child = prefixes[index];
      if (child) transform(child, item, path, root, known, redact, redactThenTruncate, () => undefined, structural);
      else scanLoose(item, path, known, redact, structural);
    });
    return;
  }
  if (value && typeof value === "object" && !Array.isArray(value) && (node.properties || node.type === "object" || node.additionalProperties)) {
    const obj = value as Record<string, unknown>;
    const props = node.properties ?? {};
    for (const [key, child] of Object.entries(props)) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        transform(child, obj[key], `${path}/${key}`, root, known, redact, redactThenTruncate, (next) => {
          obj[key] = next;
        }, structural);
      }
    }
    const additional = node.additionalProperties;
    for (const key of Object.keys(obj)) {
      if (Object.prototype.hasOwnProperty.call(props, key)) continue;
      if (redact(key, known).text !== key) structural.push({ path: path || "/", code: "secret_in_structural_field" });
      if (additional && typeof additional === "object") {
        transform(additional, obj[key], path, root, known, redact, redactThenTruncate, () => undefined, structural);
      } else {
        scanLoose(obj[key], path, known, redact, structural);
      }
    }
  }
}

function scanLoose(value: unknown, path: string, known: string[], redact: Redact, structural: FieldError[]): void {
  const where = path || "/";
  if (typeof value === "string") {
    if (redact(value, known).text !== value) structural.push({ path: where, code: "secret_in_structural_field" });
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) scanLoose(item, where, known, redact, structural);
    return;
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if (redact(key, known).text !== key) structural.push({ path: where, code: "secret_in_structural_field" });
      scanLoose(obj[key], where, known, redact, structural);
    }
  }
}

function cloneJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown;
}

export interface PipelineDeps {
  redact?: Redact;
  redactThenTruncate?: RedactThenTruncate;
}

/** Validate, redact-then-truncate `x-text`, reject secrets in structural fields, validate again. */
export function writePipeline(
  name: string,
  raw: unknown,
  opts: { known?: string[]; deps?: PipelineDeps } = {},
): Validation {
  const known = opts.known ?? [];
  const redact = opts.deps?.redact ?? keepText;
  const redactThenTruncate = opts.deps?.redactThenTruncate ?? keepTruncated;
  const validated = schemaCheck(name, raw);
  if (!validated.ok) return validated;
  const located = splitName(name);
  const sub = located ? pointer(located.root, located.uri.includes("#") ? located.uri.slice(located.uri.indexOf("#") + 1) : "") : undefined;
  const spec = asNode(sub ?? located?.root);
  if (!spec || !located) return validated;
  const value = cloneJson(validated.value);
  const structural: FieldError[] = [];
  transform(spec, value, "", located.root, known, redact, redactThenTruncate, () => undefined, structural);
  if (structural.length > 0) return { ok: false, errors: structural };
  const again = schemaCheck(name, value);
  if (!again.ok) return again;
  return { ok: true, value };
}

/** Error body fragment. The message contains the field path and no input value. */
export function safeErrorMessage(code: string, path: string): { code: string; message: string } {
  const label = MESSAGES[code] ?? "error";
  return { code, message: `${label} ${path}` };
}
