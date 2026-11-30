// CLI subcommand implementations and dispatcher (C7-CLI-01..05, C7-KILL-03, C7-TRC-02..03).
import { lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ulid } from "ulid";
import { parse as parseYaml } from "yaml";
import {
  formatVerifyVerdict,
  isCompleteC1Envelope,
  parseExpectHead,
  scanJsonText,
  renderTrace,
  verifyEventsChain,
  type ChainFailureReason,
  type DatabaseHead,
  type ExpectAnchor,
  sanitizeTerminalDisplayField,
  type VerifyChainResult,
} from "../../../audit/index.js";
import { deriveKillReport, formatKillReport } from "../../../orchestration/index.js";
import { followGoal, FollowUnreachableError } from "../../application/follow.js";
import {
  ApiAbortedError,
  ApiHttpError,
  ApiMalformedJsonError,
  ApiUnreachableError,
  type ApiClient,
  type KillAllApiResult,
} from "../../ports/api-client.js";
import {
  ApiClientFactory,
  validateKillAllReceipt,
  validateKillGoalReceipt,
  validateGoalDiagnosticsResponse,
  type HttpFetchLike,
} from "./api-client-factory.js";
import {
  assertNoUntrustedSymlinkInCliAncestors,
  canonicalizeApiUrl,
  deletePendingKill,
  ensurePendingKillDurable,
  inspectPendingKills,
  publishTraceFilesPinned,
  readBoundedRegularFileNoFollow,
  readLastGoal,
  saveLastGoal,
  savePendingKill,
  type CliStateFsOps,
} from "./cli-state.js";
import {
  createCommandRegistry,
  type CliContext,
  type CliIo,
  type CommandRegistry,
  type FactoryLike,
} from "./command-registry.js";
import { EXIT_CODES, exitCodeForApiStatus, renderHelpText } from "./exit-codes.js";
import { formatMonitorLine, sanitizeTerminalText, shouldUseColor, stripTerminalControl } from "./terminal.js";

export { readLastGoal, saveLastGoal };

const GOAL_ID_RE = /^g_[0-9A-HJKMNP-TV-Z]{26}$/;
const KILL_ID_RE = /^kill-[0-9a-f]{32}$/;
const DEFAULT_API_URL = "http://127.0.0.1:8787";
const MAX_TRACE_FILE_BYTES = 32 * 1024 * 1024;
const MAX_REQUEST_FILE_BYTES = 8 * 1024 * 1024;
const MAX_CONFIG_FILE_BYTES = 1024 * 1024;
const SECRET_YAML_KEYS = new Set([
  "database_url",
  "migration_database_url",
  "anthropic_api_key",
  "openai_api_key",
  "token_viewer",
  "token_operator",
  "token_admin",
]);

const KNOWN_C1_FLAGS = new Set([
  "worker.real",
  "sandbox.container",
  "review.llm",
  "trigger.github",
  "workflow.large",
  "telemetry.otlp",
]);

const TEST_ONLY_YAML_TO_ENV: Readonly<Record<string, string>> = {
  test_fault: "CIMEDIC_TEST_FAULT",
  test_pause_dir: "CIMEDIC_TEST_PAUSE_DIR",
  test_trigger_timeout_s: "CIMEDIC_TEST_TRIGGER_TIMEOUT_S",
  test_llm_base_url: "CIMEDIC_TEST_LLM_BASE_URL",
  test_onboarding_limit_s: "CIMEDIC_TEST_ONBOARDING_LIMIT_S",
  test_trap_run_limit_s: "CIMEDIC_TEST_TRAP_RUN_LIMIT_S",
  test_time_scale: "CIMEDIC_TEST_TIME_SCALE",
  test_inprocess_turn_timeout_factor: "CIMEDIC_TEST_INPROCESS_TURN_TIMEOUT_FACTOR",
  test_progress_interval_s: "CIMEDIC_TEST_PROGRESS_INTERVAL_S",
};

const TEST_ONLY_ENV_KEYS = new Set<string>(Object.values(TEST_ONLY_YAML_TO_ENV));

const KNOWN_C1_YAML_KEYS = new Set([
  "store",
  "llm_provider",
  "llm_model",
  "script_path",
  "worker_kind",
  "worker_model",
  "worker_max_budget_usd",
  "claude_bin",
  "worker_image",
  "egress_proxy_url",
  "api_bind",
  "api_port",
  "api_url",
  "allow_non_loopback",
  "metrics_bind",
  "max_workers",
  "max_active_goals",
  "scheduler_concurrency",
  "fixtures_root",
  "data_dir",
  "log_level",
  "host_id",
  "otel_exporter_otlp_endpoint",
  "local_ci_allow_unconfined",
  "flags",
  ...Object.keys(TEST_ONLY_YAML_TO_ENV),
]);

const KNOWN_C1_CIMEDIC_ENV_KEYS = new Set([
  "CIMEDIC_CONFIG",
  "CIMEDIC_STORE",
  "CIMEDIC_LLM_PROVIDER",
  "CIMEDIC_LLM_MODEL",
  "CIMEDIC_SCRIPT_PATH",
  "CIMEDIC_WORKER_KIND",
  "CIMEDIC_WORKER_MODEL",
  "CIMEDIC_WORKER_MAX_BUDGET_USD",
  "CIMEDIC_CLAUDE_BIN",
  "CIMEDIC_WORKER_IMAGE",
  "CIMEDIC_EGRESS_PROXY_URL",
  "CIMEDIC_API_BIND",
  "CIMEDIC_API_PORT",
  "CIMEDIC_API_URL",
  "CIMEDIC_ALLOW_NON_LOOPBACK",
  "CIMEDIC_METRICS_BIND",
  "CIMEDIC_MAX_WORKERS",
  "CIMEDIC_MAX_ACTIVE_GOALS",
  "CIMEDIC_SCHEDULER_CONCURRENCY",
  "CIMEDIC_FIXTURES_ROOT",
  "CIMEDIC_DATA_DIR",
  "CIMEDIC_LOG_LEVEL",
  "CIMEDIC_HOST_ID",
  "CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED",
  "CIMEDIC_TOKEN_VIEWER",
  "CIMEDIC_TOKEN_OPERATOR",
  "CIMEDIC_TOKEN_ADMIN",
  ...TEST_ONLY_ENV_KEYS,
]);

export interface ClientCliConfig {
  readonly api_url: string;
  readonly data_dir: string;
}

export interface ResolveClientCliConfigOptions {
  /**
   * Optional C1 `infra.loadConfig` validator injected by `src/cli-main.ts` so full C1 schema &
   * key validation executes on client CLI commands without ever reading `script_path` on disk.
   */
  readonly loadC1Config?: (
    env: Record<string, string | undefined>,
    fileText?: string | null,
  ) =>
    | { readonly ok: true; readonly config: { readonly api_url: string; readonly data_dir: string } }
    | { readonly ok: false; readonly errors: readonly string[] };
}

/**
 * Resolves client CLI configuration (`api_url`, `data_dir`) using full C1-CFG-01 / C1-CFG-01b
 * key/flag/testOnly validation (`defaults < config.yaml < environment`) WITHOUT opening or reading
 * server-only `script_path` files on disk (R10-01 / R12-01 / A1 C2 / A2 #1).
 */
export function resolveClientCliConfig(
  env: Record<string, string | undefined>,
  cwd: string,
  options?: ResolveClientCliConfigOptions,
): { readonly ok: true; readonly config: ClientCliConfig } | { readonly ok: false; readonly error: string } {
  let doc: Record<string, unknown> = {};
  const rawCfgPath = env["CIMEDIC_CONFIG"];
  if (typeof rawCfgPath === "string" && rawCfgPath.length > 0) {
    const cfgRead = readBoundedRegularFileNoFollow(resolve(cwd, rawCfgPath), MAX_CONFIG_FILE_BYTES);
    if (!cfgRead.ok) {
      return { ok: false, error: "config file unreadable" };
    }
    const text = cfgRead.bytes.toString("utf8");
    if (text.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = parseYaml(text);
      } catch {
        return { ok: false, error: "config file invalid yaml" };
      }
      if (parsed !== null && parsed !== undefined) {
        if (typeof parsed !== "object" || Array.isArray(parsed)) {
          return { ok: false, error: "config file invalid yaml" };
        }
        doc = parsed as Record<string, unknown>;
      }
    }
  }

  const isTestEnv = typeof env["NODE_ENV"] === "string" && env["NODE_ENV"] === "test";

  // 1. Validate YAML keys against C1 secret & known-key allowlist (C1-CFG-01 / 01b)
  for (const key of Object.keys(doc)) {
    if (SECRET_YAML_KEYS.has(key)) {
      return { ok: false, error: `secrets must come from environment: ${key}` };
    }
    if (!KNOWN_C1_YAML_KEYS.has(key)) {
      return { ok: false, error: `unknown key ${key}` };
    }
    const testEnvName = TEST_ONLY_YAML_TO_ENV[key];
    if (testEnvName && !isTestEnv) {
      return { ok: false, error: `test-only key ${testEnvName}` };
    }
  }

  if (Object.prototype.hasOwnProperty.call(doc, "flags")) {
    const rawFlags = doc["flags"];
    if (rawFlags === null || typeof rawFlags !== "object" || Array.isArray(rawFlags)) {
      return { ok: false, error: "flags invalid" };
    }
    for (const [name, value] of Object.entries(rawFlags as Record<string, unknown>)) {
      if (!KNOWN_C1_FLAGS.has(name)) {
        return { ok: false, error: `unknown flag ${name}` };
      }
      if (typeof value !== "boolean") {
        return { ok: false, error: `CIMEDIC_FLAG_${name.toUpperCase().replaceAll(".", "_")} invalid` };
      }
    }
  }

  // 2. Validate ALL non-empty CIMEDIC_* env keys & flags against C1 allowlist (C1-CFG-01 / 01b)
  for (const [key, raw] of Object.entries(env)) {
    if (typeof raw !== "string" || raw.length === 0) continue;
    if (key.startsWith("CIMEDIC_FLAG_")) {
      const flagName = key.slice("CIMEDIC_FLAG_".length).toLowerCase().replaceAll("_", ".");
      if (!KNOWN_C1_FLAGS.has(flagName)) {
        return { ok: false, error: `unknown flag ${flagName}` };
      }
      if (raw !== "true" && raw !== "false") {
        return { ok: false, error: `${key} invalid` };
      }
      continue;
    }
    if (key.startsWith("CIMEDIC_")) {
      if (!KNOWN_C1_CIMEDIC_ENV_KEYS.has(key)) {
        return { ok: false, error: `unknown key ${key}` };
      }
      if (TEST_ONLY_ENV_KEYS.has(key) && !isTestEnv) {
        return { ok: false, error: `test-only key ${key}` };
      }
    }
  }

  // Validate script_path syntactically ONLY (never open/read server script file on disk).
  if (Object.prototype.hasOwnProperty.call(doc, "script_path") && doc["script_path"] !== undefined) {
    if (typeof doc["script_path"] !== "string" || doc["script_path"].length === 0) {
      return { ok: false, error: "CIMEDIC_SCRIPT_PATH invalid" };
    }
  }

  // 3. When composition root injects C1 `infra.loadConfig`, run full C1 schema validation on
  //    sanitized env/doc (omitting script_path disk read & server-only token min-length rules).
  if (options?.loadC1Config) {
    const sanitizedDoc: Record<string, unknown> = { ...doc };
    delete sanitizedDoc["script_path"];

    const sanitizedEnv: Record<string, string | undefined> = { ...env };
    delete sanitizedEnv["CIMEDIC_SCRIPT_PATH"];
    delete sanitizedEnv["CIMEDIC_TOKEN_VIEWER"];
    delete sanitizedEnv["CIMEDIC_TOKEN_OPERATOR"];
    delete sanitizedEnv["CIMEDIC_TOKEN_ADMIN"];
    if (typeof sanitizedEnv["DATABASE_URL"] !== "string" || sanitizedEnv["DATABASE_URL"].length === 0) {
      sanitizedEnv["DATABASE_URL"] = "postgres://127.0.0.1/cimedic-cli";
    }
    const hasEnvProvider =
      typeof sanitizedEnv["CIMEDIC_LLM_PROVIDER"] === "string" && sanitizedEnv["CIMEDIC_LLM_PROVIDER"].length > 0;
    const hasYamlProvider = Object.prototype.hasOwnProperty.call(sanitizedDoc, "llm_provider");
    if (!hasEnvProvider && !hasYamlProvider) {
      sanitizedEnv["CIMEDIC_LLM_PROVIDER"] = "scripted";
    }

    const c1Loaded = options.loadC1Config(sanitizedEnv, JSON.stringify(sanitizedDoc));
    if (!c1Loaded.ok) {
      return { ok: false, error: c1Loaded.errors[0] ?? "config invalid" };
    }
  }

  let apiUrl = DEFAULT_API_URL;
  if (Object.prototype.hasOwnProperty.call(doc, "api_url") && doc["api_url"] !== undefined) {
    const canonical = canonicalizeApiUrl(doc["api_url"]);
    if (canonical === null) {
      return { ok: false, error: "CIMEDIC_API_URL invalid" };
    }
    apiUrl = canonical;
  }
  const envApiUrl = env["CIMEDIC_API_URL"];
  if (typeof envApiUrl === "string" && envApiUrl.length > 0) {
    const canonical = canonicalizeApiUrl(envApiUrl);
    if (canonical === null) {
      return { ok: false, error: "CIMEDIC_API_URL invalid" };
    }
    apiUrl = canonical;
  }

  let rawDataDir = "./data";
  if (Object.prototype.hasOwnProperty.call(doc, "data_dir") && doc["data_dir"] !== undefined) {
    const raw = doc["data_dir"];
    if (typeof raw !== "string" || raw.trim().length === 0) {
      return { ok: false, error: "CIMEDIC_DATA_DIR invalid" };
    }
    rawDataDir = raw.trim();
  }
  const envDataDir = env["CIMEDIC_DATA_DIR"];
  if (typeof envDataDir === "string" && envDataDir.length > 0) {
    if (envDataDir.trim().length === 0) {
      return { ok: false, error: "CIMEDIC_DATA_DIR invalid" };
    }
    rawDataDir = envDataDir.trim();
  }

  return {
    ok: true,
    config: {
      api_url: apiUrl,
      data_dir: resolve(cwd, rawDataDir),
    },
  };
}

/**
 * Resolves the CLI state directory using the same precedence as C1 config (A1-Imp3):
 * CIMEDIC_DATA_DIR env > YAML `data_dir` in CIMEDIC_CONFIG > `./data` (relative to cwd).
 */
function resolveCliDataDir(env: Record<string, string | undefined>, cwd: string): string {
  const envDir = env["CIMEDIC_DATA_DIR"]?.trim();
  if (envDir) {
    return resolve(cwd, envDir);
  }
  const cfgPath = env["CIMEDIC_CONFIG"]?.trim();
  if (cfgPath) {
    const cfgRead = readBoundedRegularFileNoFollow(resolve(cwd, cfgPath), MAX_CONFIG_FILE_BYTES);
    if (cfgRead.ok) {
      try {
        const parsed = parseYaml(cfgRead.bytes.toString("utf8")) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const yamlDir = (parsed as Record<string, unknown>)["data_dir"];
          if (typeof yamlDir === "string" && yamlDir.trim().length > 0) {
            return resolve(cwd, yamlDir.trim());
          }
        }
      } catch {
        // Invalid YAML handled by config validation; fall back to C1 default ./data.
      }
    }
  }
  return resolve(cwd, "data");
}

/**
 * Resolves the CLI API base URL using C1-CFG-01 precedence (R9-05 / A1 C5):
 * CIMEDIC_API_URL env > pre-resolved C1 config apiUrl > YAML `api_url` in CIMEDIC_CONFIG > default http://127.0.0.1:8787.
 */
function resolveCliApiUrl(
  env: Record<string, string | undefined>,
  cwd: string,
  explicitApiUrl?: string,
): string {
  const envUrl = env["CIMEDIC_API_URL"]?.trim();
  if (envUrl) {
    return envUrl;
  }
  const explicit = explicitApiUrl?.trim();
  if (explicit) {
    return explicit;
  }
  const cfgPath = env["CIMEDIC_CONFIG"]?.trim();
  if (cfgPath) {
    const cfgRead = readBoundedRegularFileNoFollow(resolve(cwd, cfgPath), MAX_CONFIG_FILE_BYTES);
    if (cfgRead.ok) {
      try {
        const parsed = parseYaml(cfgRead.bytes.toString("utf8")) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const yamlUrl = (parsed as Record<string, unknown>)["api_url"];
          if (typeof yamlUrl === "string" && yamlUrl.trim().length > 0) {
            return yamlUrl.trim();
          }
        }
      } catch {
        // Invalid YAML handled by config validation; fall back to default API URL.
      }
    }
  }
  return DEFAULT_API_URL;
}

export interface CliRunOptions {
  readonly env: Record<string, string | undefined>;
  readonly cwd: string;
  readonly io: CliIo;
  /** Optional C1-resolved API URL passed by composition root (`src/cli-main.ts`, R9-05 / A1 C5). */
  readonly apiUrl?: string;
  /** Optional C1-resolved data directory passed by composition root (`src/cli-main.ts`, R10-01 / A2 #1). */
  readonly dataDir?: string;
  /** Set by `src/cli-main.ts` after startup config validation has already succeeded. */
  readonly skipClientConfigValidation?: boolean;
  readonly apiClient?: ApiClient;
  readonly localCiHandler?: (args: string[], ctx: CliContext) => Promise<number>;
  readonly compositionRoots?: Record<string, Record<string, FactoryLike>>;
  readonly registry?: CommandRegistry;
  readonly pollIntervalMs?: number;
  readonly killConfirmTimeoutMs?: number;
  readonly now?: () => number;
  readonly stateFsOps?: CliStateFsOps;
  /** Injected HTTP transport. Used when loopback listen is forbidden (R29-07). */
  readonly fetchImpl?: HttpFetchLike;
}

type MinCliRole = "viewer" | "operator" | "admin";

function resolveToken(
  env: Record<string, string | undefined>,
  minRole: MinCliRole,
): { token: string; role: MinCliRole } | { missing: string } {
  const viewer = env["CIMEDIC_TOKEN_VIEWER"]?.trim() ?? "";
  const operator = env["CIMEDIC_TOKEN_OPERATOR"]?.trim() ?? "";
  const admin = env["CIMEDIC_TOKEN_ADMIN"]?.trim() ?? "";
  if (minRole === "admin") {
    return admin ? { token: admin, role: "admin" } : { missing: "CIMEDIC_TOKEN_ADMIN" };
  }
  if (minRole === "operator") {
    if (operator) return { token: operator, role: "operator" };
    if (admin) return { token: admin, role: "admin" };
    return { missing: "CIMEDIC_TOKEN_OPERATOR" };
  }
  if (viewer) return { token: viewer, role: "viewer" };
  if (operator) return { token: operator, role: "operator" };
  if (admin) return { token: admin, role: "admin" };
  return { missing: "CIMEDIC_TOKEN_VIEWER" };
}

function resolveExactRoleToken(
  env: Record<string, string | undefined>,
  role: "operator" | "admin",
): { token: string; role: "operator" | "admin" } | { missing: string } {
  if (role === "admin") {
    const admin = env["CIMEDIC_TOKEN_ADMIN"]?.trim() ?? "";
    return admin ? { token: admin, role: "admin" } : { missing: "CIMEDIC_TOKEN_ADMIN" };
  }
  const operator = env["CIMEDIC_TOKEN_OPERATOR"]?.trim() ?? "";
  return operator ? { token: operator, role: "operator" } : { missing: "CIMEDIC_TOKEN_OPERATOR" };
}

function flagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

// R28-03 (A1 #3): strict argument surface for the stop/trace commands. Unknown options, missing
// flag values, and extraneous positional args are usage errors (exit 2) detected BEFORE any local
// state read or HTTP request, so a mistyped command can never widen the stop scope or fire a POST.
function parseStrictArgs(
  args: string[],
  valueFlags: ReadonlySet<string>,
  booleanFlags: ReadonlySet<string>,
):
  | { ok: true; flags: Set<string>; values: Map<string, string>; positional: string[] }
  | { ok: false; error: string } {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const positional: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a.startsWith("-")) {
      if (valueFlags.has(a)) {
        const v = args[i + 1];
        if (v === undefined || v.startsWith("-")) return { ok: false, error: `missing value for ${a}` };
        values.set(a, v);
        i += 1;
      } else if (booleanFlags.has(a)) {
        flags.add(a);
      } else {
        return { ok: false, error: `unknown option: ${a}` };
      }
      continue;
    }
    positional.push(a);
  }
  return { ok: true, flags, values, positional };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveFn) => setTimeout(resolveFn, ms));
}

function handleApiError(err: unknown, io: CliIo): number {
  if (err instanceof ApiAbortedError) {
    return EXIT_CODES.INTERRUPTED;
  }
  if (err instanceof ApiHttpError) {
    const reqPart = err.requestId ? ` request_id=${sanitizeTerminalText(err.requestId)}` : "";
    const killPart = err.killId ? ` kill_id=${sanitizeTerminalText(err.killId)}` : "";
    io.stderr(`error: ${sanitizeTerminalText(err.code)}${reqPart}${killPart}\n`);
    return exitCodeForApiStatus(err.status);
  }
  if (err instanceof ApiMalformedJsonError) {
    io.stderr(`invalid trace: ${sanitizeTerminalText(err.message)}\n`);
    return EXIT_CODES.USAGE_OR_INPUT;
  }
  if (err instanceof ApiUnreachableError || err instanceof FollowUnreachableError) {
    io.stderr("api unreachable\n");
    return EXIT_CODES.API_UNREACHABLE;
  }
  io.stderr(`unexpected: ${sanitizeTerminalText(err instanceof Error ? err.message : String(err))}\n`);
  return EXIT_CODES.UNEXPECTED;
}

class ConfirmDeadlineExceeded extends Error {
  constructor() {
    super("kill confirmation deadline exceeded");
    this.name = "ConfirmDeadlineExceeded";
  }
}

// R25-03 (A2 #2): a confirmation event stream that violates goal_id / contiguous goal_seq / pagination
// cursor integrity is corrupt evidence, NOT a transient timeout. It fails closed (EXIT_CODES.UNEXPECTED)
// and retains the pending-kill record instead of retrying until the deadline or deleting the record.
class CorruptConfirmationStreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CorruptConfirmationStreamError";
  }
}

function raceDeadline<T>(work: Promise<T>, remainingMs: number, ac: AbortController): Promise<T> {
  if (remainingMs <= 0) {
    ac.abort();
    work.catch(() => undefined);
    return Promise.reject(new ConfirmDeadlineExceeded());
  }
  work.catch(() => undefined);
  return new Promise<T>((resolveFn, rejectFn) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      ac.abort();
      rejectFn(new ConfirmDeadlineExceeded());
    }, remainingMs);
    work.then(
      (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveFn(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectFn(err);
      },
    );
  });
}

const CONFIRM_PAGE_LIMIT = 500;

async function fetchAllEventsBounded(
  api: ApiClient,
  goalId: string,
  token: string,
  deadlineMs: number,
  now: () => number,
  expectedInstanceId?: string,
): Promise<Array<Record<string, unknown>>> {
  const all: Array<Record<string, unknown>> = [];
  let after = 0;
  for (;;) {
    const remaining = deadlineMs - now();
    const ac = new AbortController();
    const page = await raceDeadline(
      api.getGoalEvents(
        goalId,
        {
          after,
          limit: CONFIRM_PAGE_LIMIT,
          signal: ac.signal,
          ...(expectedInstanceId !== undefined ? { expectInstanceId: expectedInstanceId } : {}),
        },
        token,
      ),
      remaining,
      ac,
    );
    if (
      expectedInstanceId !== undefined &&
      page.instance_id !== undefined &&
      page.instance_id !== expectedInstanceId
    ) {
      throw new ApiHttpError(
        409,
        "instance_id_mismatch",
        `backend instance_id mismatch on events read (expected ${expectedInstanceId}, received ${page.instance_id})`,
        null,
      );
    }
    // R25-03 (A2 #2): verify per-page array shape, per-event goal_id, strictly contiguous goal_seq
    // (after + 1 upward), and pagination cursor integrity. A foreign goal, a gap, or a stalled/truncated
    // page is corrupt evidence and fails closed (never treated as a transient retryable timeout).
    if (!Array.isArray(page.events)) {
      throw new CorruptConfirmationStreamError(`events page is not an array for goal ${goalId}`);
    }
    let expectedSeq = after + 1;
    for (const ev of page.events) {
      if (ev["goal_id"] !== goalId) {
        throw new CorruptConfirmationStreamError(
          `confirmation event goal_id mismatch for goal ${goalId} (received ${String(ev["goal_id"])})`,
        );
      }
      if (ev["goal_seq"] !== expectedSeq) {
        throw new CorruptConfirmationStreamError(
          `confirmation event goal_seq gap for goal ${goalId} (expected ${expectedSeq}, received ${String(ev["goal_seq"])})`,
        );
      }
      expectedSeq += 1;
    }
    const lastSeq = expectedSeq - 1;
    // R26-01 (A1 #1 / A2 #1): validate pagination strictly per the OpenAPI EventPage contract
    // (`{ events, next_after }`, no `has_more`). `next_after` is null/absent ONLY at the final page;
    // a non-null `next_after` MUST equal the last returned goal_seq AND the page MUST be full, so a
    // short page with a non-null cursor (or a missing/stalled chain head) is corrupt evidence.
    const nextAfter = page.next_after;
    // R27-02 (A1 #2 / A2 #2): OpenAPI EventPage REQUIRES `next_after`; a missing cursor is corrupt
    // evidence, never a final page. Per C7-API-08 a full page always carries next_after === last
    // returned goal_seq (even a full last page, followed by an empty null-cursor page), so a full
    // page with a null cursor is malformed too.
    if (nextAfter === undefined) {
      throw new CorruptConfirmationStreamError(
        `confirmation page missing next_after cursor for goal ${goalId} (after=${after}, events=${page.events.length})`,
      );
    }
    if (nextAfter === null) {
      if (page.events.length >= CONFIRM_PAGE_LIMIT) {
        throw new CorruptConfirmationStreamError(
          `full confirmation page with null next_after for goal ${goalId} (after=${after}, events=${page.events.length})`,
        );
      }
      for (const ev of page.events) all.push(ev);
      break;
    }
    if (
      typeof nextAfter !== "number" ||
      !Number.isSafeInteger(nextAfter) ||
      nextAfter !== lastSeq ||
      page.events.length !== CONFIRM_PAGE_LIMIT
    ) {
      throw new CorruptConfirmationStreamError(
        `stalled or truncated confirmation page for goal ${goalId} (after=${after}, next_after=${String(page.next_after)}, events=${page.events.length})`,
      );
    }
    for (const ev of page.events) all.push(ev);
    after = nextAfter;
  }
  return all;
}

function eventProvesKillId(ev: Record<string, unknown>, killId: string): boolean {
  const type = ev["type"];
  if (type !== "operator.kill" && type !== "goal.stopped") return false;
  if (ev["idem_key"] === `kill:${killId}` || ev["idem_key"] === `stop:${killId}`) {
    return true;
  }
  const payload = ev["payload"];
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    return (payload as Record<string, unknown>)["kill_id"] === killId;
  }
  return false;
}

async function proveKillIdOnLiveBackend(
  api: ApiClient,
  memberGoalIds: readonly string[],
  killId: string,
  liveInstanceId: string,
  token: string,
  ctx: CliContext,
): Promise<boolean> {
  if (memberGoalIds.length === 0) return false;
  const deadline = ctx.now() + ctx.killConfirmTimeoutMs;
  for (const gid of memberGoalIds) {
    try {
      const remaining = deadline - ctx.now();
      if (remaining <= 0) return false;
      const ac = new AbortController();
      await raceDeadline(
        api.getGoal(gid, token, ac.signal, { expectInstanceId: liveInstanceId }),
        remaining,
        ac,
      );
      const events = await fetchAllEventsBounded(api, gid, token, deadline, ctx.now, liveInstanceId);
      if (!events.some((ev) => eventProvesKillId(ev, killId))) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function toFollowPage(page: {
  readonly events: ReadonlyArray<Record<string, unknown>>;
  readonly next_after: number | null;
  readonly has_more?: boolean;
  readonly server_now_ms?: number;
}) {
  const nextAfter = page.has_more === false ? null : page.next_after;
  return {
    events: [...page.events],
    next_after: nextAfter,
    ...(page.server_now_ms !== undefined ? { server_now_ms: page.server_now_ms } : {}),
  };
}

export async function waitForGoal(
  goalId: string,
  timeoutSec: number,
  token: string,
  ctx: CliContext,
  signal?: AbortSignal,
): Promise<number> {
  if (signal?.aborted) {
    return EXIT_CODES.INTERRUPTED;
  }
  const api = ctx.getApiClient();
  const useColor = shouldUseColor({ isTTY: ctx.io.isTTY, env: ctx.env });
  const waitTimeoutMs = Math.max(1, Math.round(timeoutSec * 1000));

  const result = await followGoal({
    goalId,
    fetchPage: async (after, limit, pageSignal) =>
      toFollowPage(
        await api.getGoalEvents(goalId, { after, limit, ...(pageSignal ? { signal: pageSignal } : {}) }, token),
      ),
    onEvent: (ev) => {
      ctx.io.stdout(`${formatMonitorLine(ev, { color: useColor })}\n`);
    },
    pollIntervalMs: ctx.pollIntervalMs,
    waitTimeoutMs,
    nowMs: ctx.now,
    sleep,
    ...(signal ? { signal } : {}),
  });
  if (result.aborted || signal?.aborted) {
    return EXIT_CODES.INTERRUPTED;
  }
  if (result.timedOut || result.terminal === null) {
    let state = "unknown";
    try {
      const stateAc = new AbortController();
      const g = await raceDeadline(api.getGoal(goalId, token, stateAc.signal), 200, stateAc);
      if (typeof g["state"] === "string") state = g["state"];
    } catch {
      // Best-effort state lookup bounded strictly so wait --timeout cannot hang.
    }
    ctx.io.stderr(`wait timed out, goal ${stripTerminalControl(goalId)} still ${stripTerminalControl(state)}\n`);
    return EXIT_CODES.NOT_CONFIRMED_IN_TIME;
  }
  return result.terminal.state === "finished" ? EXIT_CODES.SUCCESS : EXIT_CODES.GOAL_STOPPED;
}

async function runMonitor(goalId: string, ctx: CliContext): Promise<number> {
  const tok = resolveToken(ctx.env, "viewer");
  if ("missing" in tok) {
    ctx.io.stderr(`${tok.missing} required\n`);
    return EXIT_CODES.AUTH_FAILED;
  }
  const api = ctx.getApiClient();
  const useColor = shouldUseColor({ isTTY: ctx.io.isTTY, env: ctx.env });
  try {
    await followGoal({
      goalId,
      fetchPage: async (after, limit) => toFollowPage(await api.getGoalEvents(goalId, { after, limit }, tok.token)),
      onEvent: (ev) => {
        ctx.io.stdout(`${formatMonitorLine(ev, { color: useColor })}\n`);
      },
      pollIntervalMs: ctx.pollIntervalMs,
      nowMs: ctx.now,
      sleep,
    });
    return EXIT_CODES.SUCCESS;
  } catch (err) {
    return handleApiError(err, ctx.io);
  }
}

async function confirmKillMembers(
  memberGoalIds: readonly string[],
  token: string,
  ctx: CliContext,
  expectedInstanceId?: string,
): Promise<boolean> {
  if (memberGoalIds.length === 0) {
    ctx.io.stdout("no active goals to kill\n");
    return true;
  }
  const api = ctx.getApiClient();
  const deadline = ctx.now() + ctx.killConfirmTimeoutMs;
  // R27-02 (A1 #2 / A2 #1): `reports` is a DISPLAY-ONLY last-seen cache. The confirmation verdict is
  // tracked separately per round so a member whose latest read lags last_seq, returns 503, or times
  // out can never be confirmed at deadline expiry by a stale earlier-round report.
  const reports = new Map<string, ReturnType<typeof deriveKillReport>>();
  const currentConfirmed = new Map<string, boolean>();
  const lastPrinted = new Map<string, string>();

  for (;;) {
    let allConfirmed = true;
    let timedOut = false;
    let instanceMismatch = false;
    currentConfirmed.clear();
    for (const gid of memberGoalIds) {
      try {
        const events = await fetchAllEventsBounded(
          api,
          gid,
          token,
          deadline,
          ctx.now,
          expectedInstanceId,
        );
        // R25-03 (A2 #2): cross-check the Goal view identity and that the bounded event stream covers
        // the Goal's advertised last_seq before trusting any terminal verdict.
        const goalAc = new AbortController();
        const goal = await raceDeadline(
          api.getGoal(
            gid,
            token,
            goalAc.signal,
            expectedInstanceId !== undefined ? { expectInstanceId: expectedInstanceId } : undefined,
          ),
          deadline - ctx.now(),
          goalAc,
        );
        if (!goal || typeof goal !== "object" || goal["id"] !== gid) {
          throw new CorruptConfirmationStreamError(`confirmation goal view id mismatch for goal ${gid}`);
        }
        const goalLastSeq = goal["last_seq"];
        // R26-01 (A1 #1 / A2 #1): the authoritative Goal view MUST carry a valid safe-integer last_seq
        // (chain head) before any terminal verdict can be trusted. Missing/invalid last_seq is corrupt.
        if (
          typeof goalLastSeq !== "number" ||
          !Number.isSafeInteger(goalLastSeq) ||
          goalLastSeq < 0
        ) {
          throw new CorruptConfirmationStreamError(
            `confirmation goal view missing/invalid last_seq for goal ${gid}`,
          );
        }
        if (events.length < goalLastSeq) {
          // R26-01 (A1 #1 / A2 #1, Imp #1): normal concurrent advancement appended events between the
          // events read and the Goal view read. Re-read the missing tail within the remaining confirmation
          // deadline instead of failing closed as "corrupt".
          // R27-02 (A1 #2 / A2 #1): the latest read does not cover the chain head — invalidate any
          // earlier-round confirmation for this member immediately.
          currentConfirmed.set(gid, false);
          allConfirmed = false;
          continue;
        }
        if (events.length > goalLastSeq) {
          // R27-02 (A1 #2 / A2 #2): a stream exceeding the authoritative Goal view last_seq is corrupt
          // evidence (the chain head cannot lag the stream it advertises).
          throw new CorruptConfirmationStreamError(
            `confirmation stream exceeds goal view last_seq for goal ${gid} (stream=${events.length}, last_seq=${goalLastSeq})`,
          );
        }
        const report = deriveKillReport(gid, events);
        reports.set(gid, report);
        // R26-01 (A1 #1 / A2 #1): cross-check the authoritative Goal view terminal state against the
        // derived terminal verdict. A terminal verdict that contradicts the view is corrupt evidence.
        const goalState = typeof goal["state"] === "string" ? goal["state"] : null;
        if (report.terminal !== null) {
          const viewTerminal = goalState === "finished" || goalState === "stopped";
          if (!viewTerminal || report.terminal.state !== goalState) {
            throw new CorruptConfirmationStreamError(
              `confirmation terminal view mismatch for goal ${gid} (stream=${report.terminal.state}, view=${goalState ?? "none"})`,
            );
          }
        }
        // R15-02 (A1 Imp #3 / C7-KILL-03a [late-exit]): Emit observed status transitions across polls
        // (e.g. `stop_failed` -> `gone (killed)`) as soon as they appear without duplicating identical reports.
        const formatted = formatKillReport(report);
        if (lastPrinted.get(gid) !== formatted) {
          ctx.io.stdout(`${formatted}\n`);
          lastPrinted.set(gid, formatted);
        }
        currentConfirmed.set(gid, report.confirmed);
        if (!report.confirmed) allConfirmed = false;
      } catch (err) {
        if (err instanceof ConfirmDeadlineExceeded) {
          timedOut = true;
          allConfirmed = false;
          currentConfirmed.set(gid, false);
          if (!reports.has(gid)) {
            reports.set(gid, deriveKillReport(gid, []));
          }
          break;
        }
        if (err instanceof ApiHttpError && err.code === "instance_id_mismatch") {
          ctx.io.stderr(`error: ${err.message} (pending kill record retained)\n`);
          instanceMismatch = true;
          allConfirmed = false;
          currentConfirmed.set(gid, false);
          reports.set(gid, deriveKillReport(gid, []));
          break;
        }
        // R9-05 (A1 Imp #1 / C7-KILL-03): treat transient HTTP 503 (e.g. draining/overloaded) and
        // unreachable network errors as retryable within the 15s confirmation deadline rather than
        // aborting on the first 503.
        if ((err instanceof ApiHttpError && err.status === 503) || err instanceof ApiUnreachableError) {
          allConfirmed = false;
          // R27-02 (A1 #2 / A2 #1): a failed latest read invalidates any earlier-round confirmation.
          currentConfirmed.set(gid, false);
          if (!reports.has(gid)) {
            reports.set(gid, deriveKillReport(gid, []));
          }
          continue;
        }
        throw err;
      }
    }
    if (allConfirmed || timedOut || instanceMismatch || ctx.now() >= deadline) break;
    await sleep(Math.min(ctx.pollIntervalMs, Math.max(1, deadline - ctx.now())));
  }

  let confirmed = true;
  for (const gid of memberGoalIds) {
    const report = reports.get(gid) ?? deriveKillReport(gid, []);
    const formatted = formatKillReport(report);
    if (lastPrinted.get(gid) !== formatted) {
      ctx.io.stdout(`${formatted}\n`);
      lastPrinted.set(gid, formatted);
    }
    // R27-02 (A1 #2 / A2 #1): the verdict comes ONLY from the current-round confirmation state, never
    // from the display-only last-seen report cache.
    if (currentConfirmed.get(gid) !== true) confirmed = false;
  }
  return confirmed;
}

function parseServerTrace(raw: Record<string, unknown>): {
  goalId: string;
  generatedAt: string;
  events: Array<Record<string, unknown>>;
  dbHead: DatabaseHead;
  serverVerdict: { ok: boolean; reason: ChainFailureReason | null };
} {
  const chain = (raw["chain"] ?? {}) as Record<string, unknown>;
  const events = Array.isArray(raw["events"]) ? (raw["events"] as Array<Record<string, unknown>>) : [];
  return {
    goalId: String(raw["goal_id"] ?? ""),
    generatedAt: String(raw["generated_at"] ?? new Date().toISOString()),
    events,
    dbHead: {
      last_seq: Number(chain["head_seq"] ?? 0),
      last_hash: String(chain["head"] ?? ""),
    },
    serverVerdict: {
      ok: chain["ok"] === true,
      reason: typeof chain["reason"] === "string" ? (chain["reason"] as ChainFailureReason) : null,
    },
  };
}

function verifyLocalTraceFile(filePath: string, anchor: ExpectAnchor | undefined, ctx: CliContext): number {
  const traceRead = readBoundedRegularFileNoFollow(filePath, MAX_TRACE_FILE_BYTES);
  if (!traceRead.ok) {
    ctx.io.stderr(`unreadable trace file: ${filePath} (${traceRead.code})\n`);
    return EXIT_CODES.USAGE_OR_INPUT;
  }
  const content = traceRead.bytes.toString("utf8");

  const rawLines = content.split("\n");
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  if (rawLines.length === 0) {
    ctx.io.stderr("empty trace\n");
    return EXIT_CODES.USAGE_OR_INPUT;
  }

  const events: Array<Record<string, unknown>> = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!;
    if (line.trim().length === 0) {
      ctx.io.stderr(`invalid trace file: line ${i + 1}\n`);
      return EXIT_CODES.USAGE_OR_INPUT;
    }
    try {
      const scan = scanJsonText(line);
      if (!scan.ok) {
        ctx.io.stderr(
          `invalid trace file: line ${i + 1}${scan.reason === "duplicate_key" ? " duplicate key" : ""}\n`,
        );
        return EXIT_CODES.USAGE_OR_INPUT;
      }
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        ctx.io.stderr(`invalid trace file: line ${i + 1}\n`);
        return EXIT_CODES.USAGE_OR_INPUT;
      }
      events.push(parsed as Record<string, unknown>);
    } catch {
      ctx.io.stderr(`invalid trace file: line ${i + 1}\n`);
      return EXIT_CODES.USAGE_OR_INPUT;
    }
  }

  const firstGoalId = events[0]?.["goal_id"];
  if (typeof firstGoalId !== "string" || firstGoalId.length === 0) {
    ctx.io.stderr("invalid trace file: line 1\n");
    return EXIT_CODES.USAGE_OR_INPUT;
  }

  // Sibling trace.head.json is optional ONLY when genuinely absent (ENOENT).
  // Any present-but-unreadable, symlink/non-regular, corrupt JSON, or malformed head file
  // MUST fail as invalid input (exit 2) so a truncated trace can never pass as "chain ok" (A1-#6 / A2-Imp4).
  const headPath = join(dirname(filePath), "trace.head.json");
  let headExists = false;
  try {
    const headSt = lstatSync(headPath);
    headExists = true;
    if (headSt.isSymbolicLink() || !headSt.isFile()) {
      ctx.io.stderr(`invalid trace.head.json: must be a regular file (${headPath})\n`);
      return EXIT_CODES.USAGE_OR_INPUT;
    }
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code !== "ENOENT") {
      ctx.io.stderr(`invalid trace.head.json: unreadable (${code ?? "io"})\n`);
      return EXIT_CODES.USAGE_OR_INPUT;
    }
  }

  let dbHead: DatabaseHead | undefined;
  if (headExists) {
    const headRead = readBoundedRegularFileNoFollow(headPath, 64 * 1024);
    if (!headRead.ok) {
      ctx.io.stderr(`invalid trace.head.json: ${headRead.code}\n`);
      return EXIT_CODES.USAGE_OR_INPUT;
    }
    let parsedHead: unknown;
    const headText = headRead.bytes.toString("utf8");
    try {
      const headScan = scanJsonText(headText);
      if (!headScan.ok) {
        ctx.io.stderr(
          `invalid trace.head.json: ${headScan.reason === "duplicate_key" ? "duplicate key" : "malformed JSON"}\n`,
        );
        return EXIT_CODES.USAGE_OR_INPUT;
      }
      parsedHead = JSON.parse(headText);
    } catch {
      ctx.io.stderr("invalid trace.head.json: malformed JSON\n");
      return EXIT_CODES.USAGE_OR_INPUT;
    }
    if (!parsedHead || typeof parsedHead !== "object" || Array.isArray(parsedHead)) {
      ctx.io.stderr("invalid trace.head.json: expected JSON object\n");
      return EXIT_CODES.USAGE_OR_INPUT;
    }
    const obj = parsedHead as { db_head?: unknown; db_head_seq?: unknown };
    if (
      typeof obj.db_head !== "string" ||
      !/^[0-9a-f]{64}$/.test(obj.db_head) ||
      typeof obj.db_head_seq !== "number" ||
      !Number.isSafeInteger(obj.db_head_seq) ||
      obj.db_head_seq < 1
    ) {
      ctx.io.stderr("invalid trace.head.json: missing valid db_head (64-hex) and positive integer db_head_seq\n");
      return EXIT_CODES.USAGE_OR_INPUT;
    }
    dbHead = { last_hash: obj.db_head, last_seq: obj.db_head_seq };
  }

  const verify = verifyEventsChain(firstGoalId, events, {
    ...(dbHead ? { dbHead } : {}),
    ...(anchor ? { anchor } : {}),
  });
  if (!verify.ok || verify.verdict_mismatch) {
    ctx.io.stdout(`${formatVerifyVerdict(verify)}\n`);
    return EXIT_CODES.TRACE_INTEGRITY_FAILURE;
  }
  if (events.some((ev) => !isCompleteC1Envelope(ev))) {
    ctx.io.stderr("invalid trace file: incomplete C1 envelope\n");
    return EXIT_CODES.TRACE_INTEGRITY_FAILURE;
  }
  ctx.io.stdout(`${formatVerifyVerdict(verify)}\n`);
  return EXIT_CODES.SUCCESS;
}

async function runTraceCommand(args: string[], ctx: CliContext, forceVerify: boolean): Promise<number> {
  // R28-03 (A1 #3): strict argument surface BEFORE any file read or trace request — unknown
  // options, missing flag values, and extraneous positional args are usage errors (exit 2).
  const parsed = parseStrictArgs(
    args,
    new Set(["--out", "--expect-head"]),
    new Set(["--verify"]),
  );
  if (!parsed.ok) {
    ctx.io.stderr(`usage: ${forceVerify ? "verify-trace" : "trace"} ${stripTerminalControl(parsed.error)}\n`);
    return EXIT_CODES.USAGE_OR_INPUT;
  }
  if (parsed.positional.length > 1) {
    ctx.io.stderr("usage: trace accepts exactly one goal id or trace path\n");
    return EXIT_CODES.USAGE_OR_INPUT;
  }
  const expectRaw = parsed.values.get("--expect-head");
  let anchor: { hash: string; seq?: number } | undefined;
  if (expectRaw !== undefined) {
    try {
      anchor = parseExpectHead(expectRaw);
    } catch {
      ctx.io.stderr("invalid --expect-head\n");
      return EXIT_CODES.USAGE_OR_INPUT;
    }
  }
  const outArg = parsed.values.get("--out");
  const verifyOnly = forceVerify || parsed.flags.has("--verify");

  const target = parsed.positional[0];
  if (!target) {
    ctx.io.stderr("missing goal id or trace path\n");
    return EXIT_CODES.USAGE_OR_INPUT;
  }

  if (forceVerify && !GOAL_ID_RE.test(target)) {
    return verifyLocalTraceFile(resolve(ctx.cwd, target), anchor, ctx);
  }
  if (!GOAL_ID_RE.test(target)) {
    ctx.io.stderr(`invalid goal id: ${target}\n`);
    return EXIT_CODES.USAGE_OR_INPUT;
  }

  const outDir = resolve(ctx.cwd, outArg ?? join("runs", target));
  if (!verifyOnly) {
    try {
      assertNoUntrustedSymlinkInCliAncestors(outDir);
    } catch (err) {
      ctx.io.stderr(`${err instanceof Error ? err.message : "unsafe trace output path"}\n`);
      return EXIT_CODES.USAGE_OR_INPUT;
    }
  }

  const tok = resolveToken(ctx.env, "viewer");
  if ("missing" in tok) {
    ctx.io.stderr(`${tok.missing} required\n`);
    return EXIT_CODES.AUTH_FAILED;
  }

  try {
    const api = ctx.getApiClient();
    const traceOpts: { expectHead?: string; expectSeq?: number } = {};
    if (anchor?.hash !== undefined) traceOpts.expectHead = anchor.hash;
    if (anchor?.seq !== undefined) traceOpts.expectSeq = anchor.seq;
    const raw = await api.getTrace(target, traceOpts, tok.token);
    const parsed = parseServerTrace(raw);
    const structurallyMalformed =
      parsed.events.some((ev) => ev === null || typeof ev !== "object" || Array.isArray(ev)) ||
      (parsed.events.length === 0 && (parsed.dbHead.last_seq > 0 || parsed.dbHead.last_hash.length === 64));
    if (structurallyMalformed) {
      ctx.io.stderr("trace input is not a sequence of event objects\n");
      return EXIT_CODES.USAGE_OR_INPUT;
    }
    const baseVerify = verifyEventsChain(target, parsed.events, {
      dbHead: parsed.dbHead,
      ...(anchor ? { anchor } : {}),
      serverVerdict: parsed.serverVerdict,
    });
    const responseGoalMismatch = parsed.goalId.length > 0 && parsed.goalId !== target;
    const hasForeignGoalEvent = parsed.events.some(
      (ev) => typeof ev["goal_id"] === "string" && ev["goal_id"] !== target,
    );
    const verify: VerifyChainResult = responseGoalMismatch
      ? {
          ...baseVerify,
          ok: false,
          first_bad_seq: baseVerify.first_bad_seq ?? (parsed.events.length > 0 ? 1 : null),
          reason: baseVerify.reason ?? "genesis_mismatch",
          verdict_mismatch: true,
        }
      : baseVerify;

    if (responseGoalMismatch || hasForeignGoalEvent) {
      ctx.io.stderr(
        `trace goal_id mismatch: requested ${sanitizeTerminalDisplayField(target)}, received ${sanitizeTerminalDisplayField(parsed.goalId || "foreign event")}\n`,
      );
      ctx.io.stdout(`${formatVerifyVerdict(verify)}\n`);
      return EXIT_CODES.TRACE_INTEGRITY_FAILURE;
    }

    if (
      verify.ok &&
      !verify.verdict_mismatch &&
      parsed.events.some((ev) => !isCompleteC1Envelope(ev))
    ) {
      ctx.io.stderr("invalid trace: incomplete C1 envelope\n");
      return EXIT_CODES.TRACE_INTEGRITY_FAILURE;
    }

    if (verifyOnly) {
      ctx.io.stdout(`${formatVerifyVerdict(verify)}\n`);
    } else {
      const rendered = renderTrace({
        goalId: target,
        generatedAt: parsed.generatedAt,
        events: parsed.events,
        dbHead: parsed.dbHead,
        verify,
      });
      try {
        // R27-04 (A1 #5 / A2 #5): ONE kernel-pinned, dev+ino-verified output directory handle is
        // retained across all three trace file publishes (no per-file realpath/reopen by path string).
        publishTraceFilesPinned(
          outDir,
          [
            { leaf: "trace.jsonl", content: rendered.traceJsonl },
            { leaf: "trace.head.json", content: rendered.traceHeadJson },
            { leaf: "trace.md", content: rendered.traceMd },
          ],
          0o644,
          {
            ...ctx.stateFsOps,
            onTraceCommitWarning: (message: string) => {
              ctx.io.stderr(message.endsWith("\n") ? message : `${message}\n`);
              ctx.stateFsOps?.onTraceCommitWarning?.(message);
            },
          },
        );
      } catch (err) {
        ctx.io.stderr(`${err instanceof Error ? err.message : "unsafe trace output path"}\n`);
        return EXIT_CODES.USAGE_OR_INPUT;
      }
      for (const line of rendered.cliLines) {
        ctx.io.stdout(`${line}\n`);
      }
    }

    return verify.ok && !verify.verdict_mismatch ? EXIT_CODES.SUCCESS : EXIT_CODES.TRACE_INTEGRITY_FAILURE;
  } catch (err) {
    return handleApiError(err, ctx.io);
  }
}

export function createDefaultCommandRegistry(): CommandRegistry {
  const registry = createCommandRegistry();

  registry.register({
    name: "local-ci",
    summary: "Run trusted fixture acceptance tests and submit a Goal on failure",
    async run(args, ctx) {
      const tok = resolveToken(ctx.env, "operator");
      if ("missing" in tok) {
        ctx.io.stderr(`${tok.missing} required\n`);
        return EXIT_CODES.AUTH_FAILED;
      }
      if (!ctx.localCiHandler) {
        ctx.io.stderr("local-ci handler not wired\n");
        return EXIT_CODES.UNEXPECTED;
      }
      return ctx.localCiHandler(args, ctx);
    },
  });

  registry.register({
    name: "goal",
    summary: "Submit or inspect Goals (goal submit | goal show)",
    async run(args, ctx) {
      const sub = args[0];
      const rest = args.slice(1);
      if (sub === "submit") {
        const reqFile = flagValue(rest, "--request-file");
        const wait = hasFlag(rest, "--wait");
        const timeoutRaw = flagValue(rest, "--timeout");
        const timeoutSec = timeoutRaw !== undefined ? Number(timeoutRaw) : 600;
        if (timeoutRaw !== undefined && (!Number.isFinite(timeoutSec) || timeoutSec <= 0)) {
          ctx.io.stderr("invalid --timeout\n");
          return EXIT_CODES.USAGE_OR_INPUT;
        }

        if (reqFile !== undefined) {
          const tok = resolveToken(ctx.env, "operator");
          if ("missing" in tok) {
            ctx.io.stderr(`${tok.missing} required\n`);
            return EXIT_CODES.AUTH_FAILED;
          }
          const reqRead = readBoundedRegularFileNoFollow(resolve(ctx.cwd, reqFile), MAX_REQUEST_FILE_BYTES);
          if (!reqRead.ok) {
            ctx.io.stderr(`invalid request file: ${reqFile} (${reqRead.code})\n`);
            return EXIT_CODES.USAGE_OR_INPUT;
          }
          let parsed: { idempotency_key?: unknown; body?: unknown };
          try {
            parsed = JSON.parse(reqRead.bytes.toString("utf8")) as {
              idempotency_key?: unknown;
              body?: unknown;
            };
          } catch {
            ctx.io.stderr(`invalid request file: ${reqFile}\n`);
            return EXIT_CODES.USAGE_OR_INPUT;
          }
          if (
            typeof parsed.idempotency_key !== "string" ||
            !parsed.body ||
            typeof parsed.body !== "object" ||
            Array.isArray(parsed.body)
          ) {
            ctx.io.stderr(`invalid request file: ${reqFile}\n`);
            return EXIT_CODES.USAGE_OR_INPUT;
          }
          try {
            const res = await ctx.getApiClient().submitGoal(
              {
                idempotencyKey: parsed.idempotency_key,
                body: parsed.body as Record<string, unknown>,
              },
              tok.token,
            );
            const goalId = String(res.goal["id"] ?? "");
            // R25-05 (A1 #5 / A2 Imp #2): guard the strict Goal ID grammar BEFORE saveLastGoal and BEFORE
            // printing so a malicious response id can never persist last-goal or emit terminal controls.
            if (!GOAL_ID_RE.test(goalId)) {
              ctx.io.stderr("invalid goal response payload\n");
              return EXIT_CODES.UNEXPECTED;
            }
            saveLastGoal(ctx.dataDir, goalId);
            ctx.io.stdout(`${res.created ? "created" : "replayed"} ${sanitizeTerminalText(goalId)}\n`);
            if (wait) {
              return await waitForGoal(goalId, timeoutSec, tok.token, ctx);
            }
            return EXIT_CODES.SUCCESS;
          } catch (err) {
            return handleApiError(err, ctx.io);
          }
        }

        // Alias of local-ci
        const localCi = registry.get("local-ci");
        if (!localCi) return EXIT_CODES.UNEXPECTED;
        return localCi.run(rest, ctx);
      }

      if (sub === "show") {
        const tok = resolveToken(ctx.env, "viewer");
        if ("missing" in tok) {
          ctx.io.stderr(`${tok.missing} required\n`);
          return EXIT_CODES.AUTH_FAILED;
        }
        const goalId = rest[0] && !rest[0].startsWith("--") ? rest[0] : readLastGoal(ctx.dataDir);
        if (!goalId) {
          ctx.io.stderr("no goal id given and no last goal recorded\n");
          return EXIT_CODES.USAGE_OR_INPUT;
        }
        if (!GOAL_ID_RE.test(goalId)) {
          ctx.io.stderr(`invalid goal id: ${stripTerminalControl(goalId)}\n`);
          return EXIT_CODES.USAGE_OR_INPUT;
        }
        try {
          const goal = await ctx.getApiClient().getGoal(goalId, tok.token);
          const outcomeOrReason =
            goal["outcome"] !== null && goal["outcome"] !== undefined
              ? `outcome=${sanitizeTerminalText(String(goal["outcome"]))}`
              : goal["stop_reason"] !== null && goal["stop_reason"] !== undefined
                ? `stop_reason=${sanitizeTerminalText(String(goal["stop_reason"]))}`
                : "outcome=none";
          ctx.io.stdout(
            [
              `goal: ${sanitizeTerminalText(String(goal["id"] ?? goalId))}`,
              `state: ${sanitizeTerminalText(String(goal["state"] ?? "unknown"))}`,
              `size: ${sanitizeTerminalText(String(goal["size"] ?? "unset"))}`,
              outcomeOrReason,
              `budget: ${sanitizeTerminalText(JSON.stringify(goal["budget"] ?? null))}`,
              `spent: ${sanitizeTerminalText(JSON.stringify(goal["spent"] ?? null))}`,
            ].join("\n") + "\n",
          );
          return EXIT_CODES.SUCCESS;
        } catch (err) {
          return handleApiError(err, ctx.io);
        }
      }

      if (sub === "inspect") {
        const goalId = rest[0];
        if (rest.length !== 1 || !goalId || !GOAL_ID_RE.test(goalId)) {
          ctx.io.stderr("usage: goal inspect <goal_id>\n");
          return EXIT_CODES.USAGE_OR_INPUT;
        }
        const tok = resolveToken(ctx.env, "operator");
        if ("missing" in tok) {
          ctx.io.stderr(`${tok.missing} required\n`);
          return EXIT_CODES.AUTH_FAILED;
        }
        try {
          const raw = await ctx.getApiClient().getGoalDiagnostics(goalId, tok.token);
          const diagnostics = validateGoalDiagnosticsResponse(raw, goalId);
          if (!diagnostics) {
            ctx.io.stderr("invalid goal diagnostics response\n");
            return EXIT_CODES.UNEXPECTED;
          }
          const lines = [
            `goal: ${sanitizeTerminalText(diagnostics.goal_id)}`,
            `state: ${sanitizeTerminalText(diagnostics.state)}`,
            diagnostics.lease === null
              ? "lease: none"
              : `lease: epoch=${diagnostics.lease.epoch} expires_at=${sanitizeTerminalText(diagnostics.lease.expires_at)} expired=${diagnostics.lease.expired}`,
          ];
          if (diagnostics.outbox.items.length === 0) lines.push("outbox: none");
          else for (const item of diagnostics.outbox.items) {
            lines.push(`outbox: id=${sanitizeTerminalText(item.id)} kind=${sanitizeTerminalText(item.kind)} state=${item.state} attempts=${item.attempts}`);
          }
          if (diagnostics.outbox.truncated) lines.push("outbox: truncated");
          if (diagnostics.timers.items.length === 0) lines.push("timers: none");
          else for (const item of diagnostics.timers.items) {
            lines.push(`timers: purpose=${sanitizeTerminalText(item.purpose)} generation=${item.generation} due_at=${sanitizeTerminalText(item.due_at)}`);
          }
          if (diagnostics.timers.truncated) lines.push("timers: truncated");
          ctx.io.stdout(`${lines.join("\n")}\n`);
          return EXIT_CODES.SUCCESS;
        } catch (err) {
          return handleApiError(err, ctx.io);
        }
      }

      ctx.io.stderr("usage: goal <submit|show|inspect> [options]\n");
      return EXIT_CODES.USAGE_OR_INPUT;
    },
  });

  registry.register({
    name: "monitor",
    summary: "Follow a Goal's event stream until terminal drain",
    async run(args, ctx) {
      const goalId = args[0] && !args[0].startsWith("--") ? args[0] : readLastGoal(ctx.dataDir);
      if (!goalId) {
        ctx.io.stderr("no goal id given and no last goal recorded\n");
        return EXIT_CODES.USAGE_OR_INPUT;
      }
      if (!GOAL_ID_RE.test(goalId)) {
        ctx.io.stderr(`invalid goal id: ${stripTerminalControl(goalId)}\n`);
        return EXIT_CODES.USAGE_OR_INPUT;
      }
      return runMonitor(goalId, ctx);
    },
  });

  registry.register({
    name: "kill",
    summary: "Stop a Goal (--all for global kill, --resume to retry pending kills)",
    async run(args, ctx) {
      // R28-03 (A1 #3): validate the FULL argument surface before reading local state or firing
      // any HTTP request — mutually exclusive modes, unknown options, extraneous positional args.
      const parsed = parseStrictArgs(args, new Set<string>(), new Set(["--all", "--resume"]));
      if (!parsed.ok) {
        ctx.io.stderr(`usage: kill ${stripTerminalControl(parsed.error)}\n`);
        return EXIT_CODES.USAGE_OR_INPUT;
      }
      const isResume = parsed.flags.has("--resume");
      const isAll = parsed.flags.has("--all");
      if (isAll && isResume) {
        ctx.io.stderr("usage: kill --all and --resume are mutually exclusive\n");
        return EXIT_CODES.USAGE_OR_INPUT;
      }
      if ((isAll || isResume) && parsed.positional.length > 0) {
        ctx.io.stderr("usage: kill --all/--resume takes no goal id argument\n");
        return EXIT_CODES.USAGE_OR_INPUT;
      }
      if (parsed.positional.length > 1) {
        ctx.io.stderr("usage: kill accepts at most one goal id\n");
        return EXIT_CODES.USAGE_OR_INPUT;
      }

      const currentApiUrl =
        canonicalizeApiUrl(ctx.apiUrl ?? resolveCliApiUrl(ctx.env, ctx.cwd)) ?? DEFAULT_API_URL;

      if (isResume) {
        const inspected = inspectPendingKills(ctx.dataDir);
        if (inspected.dirError !== undefined) {
          ctx.io.stderr(`error: cannot read pending-kill directory: ${inspected.dirError}\n`);
          return EXIT_CODES.UNEXPECTED;
        }
        for (const badFile of inspected.corruptFiles) {
          ctx.io.stderr(`error: corrupt pending-kill record: ${badFile}\n`);
        }
        if (inspected.records.length === 0) {
          if (inspected.corruptFiles.length > 0) {
            return EXIT_CODES.UNEXPECTED;
          }
          ctx.io.stdout("no pending kills\n");
          return EXIT_CODES.SUCCESS;
        }
        let anyUnconfirmed = false;
        let firstErrorCode: number | null = inspected.corruptFiles.length > 0 ? EXIT_CODES.UNEXPECTED : null;
        for (const rec of inspected.records) {
          // R10-02 (A1 C1 / A2 #2): Refuse & retain any record lacking canonical source `api_url` or
          // pointing to a different API instance so `--resume` can NEVER stop or clear another instance.
          const recordedOrigin = rec.api_url ? canonicalizeApiUrl(rec.api_url) : null;
          if (!recordedOrigin) {
            ctx.io.stderr(
              `pending ${rec.idempotency_key}: missing recorded api_url (refusing cross-instance resume; record retained)\n`,
            );
            if (firstErrorCode === null) firstErrorCode = EXIT_CODES.USAGE_OR_INPUT;
            continue;
          }
          if (recordedOrigin !== currentApiUrl) {
            ctx.io.stderr(
              `pending ${rec.idempotency_key}: recorded api_url mismatch (${recordedOrigin} != ${currentApiUrl}; refusing cross-instance resume; record retained)\n`,
            );
            if (firstErrorCode === null) firstErrorCode = EXIT_CODES.USAGE_OR_INPUT;
            continue;
          }
          // R24-01 (A2 #1): defense-in-depth re-check of the strict Goal ID grammar BEFORE probeInstanceId
          // and BEFORE any mutating POST on resume (inspectPendingKills already rejects malformed records).
          if (rec.scope === "goal" && (rec.goal_id === undefined || !GOAL_ID_RE.test(rec.goal_id))) {
            ctx.io.stderr(`error: corrupt pending-kill record: ${rec.idempotency_key} (invalid goal_id)\n`);
            if (firstErrorCode === null) firstErrorCode = EXIT_CODES.UNEXPECTED;
            continue;
          }

          const tok =
            rec.actor_role !== undefined
              ? resolveExactRoleToken(ctx.env, rec.actor_role)
              : resolveToken(ctx.env, rec.scope === "global" ? "admin" : "operator");
          if ("missing" in tok) {
            ctx.io.stderr(`pending ${rec.idempotency_key}: ${tok.missing} required\n`);
            if (firstErrorCode === null || firstErrorCode === EXIT_CODES.UNEXPECTED) {
              firstErrorCode = EXIT_CODES.AUTH_FAILED;
            }
            continue;
          }
          let memberIds: string[] = [];
          let resolvedInstanceId = rec.instance_id;
          try {
            const api = ctx.getApiClient();
            if (api.probeInstanceId) {
              const liveInstanceId = await api.probeInstanceId();
              if (typeof liveInstanceId !== "string" || liveInstanceId.trim().length === 0) {
                ctx.io.stderr(
                  `pending ${rec.idempotency_key}: backend did not provide valid x-cimedic-instance-id on resume (refusing mutating POST; record retained)\n`,
                );
                if (firstErrorCode === null) {
                  firstErrorCode =
                    liveInstanceId === undefined ? EXIT_CODES.API_UNREACHABLE : EXIT_CODES.UNEXPECTED;
                }
                continue;
              }
              const trimmedLiveId = liveInstanceId.trim();
              if (rec.instance_id !== undefined) {
                if (trimmedLiveId !== rec.instance_id) {
                  ctx.io.stderr(
                    `pending ${rec.idempotency_key}: backend instance_id mismatch (recorded ${rec.instance_id}, live ${trimmedLiveId}; refusing cross-instance resume; record retained)\n`,
                  );
                  if (firstErrorCode === null) firstErrorCode = EXIT_CODES.USAGE_OR_INPUT;
                  continue;
                }
              } else {
                // R14-01 (A1 Imp #1 / A2 Imp #1): A record explicitly marked `unsubmitted: true` was never sent
                // to any backend (`0` POSTs). Remove it cleanly without sending a POST so `kill --resume` never wedges.
                if (rec.unsubmitted === true) {
                  deletePendingKill(ctx.dataDir, rec.idempotency_key);
                  ctx.io.stderr(
                    `pending ${rec.idempotency_key}: removing provably unsubmitted pre-probe record (0 POSTs sent)\n`,
                  );
                  continue;
                }
                // R13-01 (A1 #1 / A2 #2): Legacy record lacks bound `instance_id` without proving non-submission.
                // NEVER blindly POST to an unverified backend; only confirm via non-mutating reads when `rec.kill_id`
                // is already proven to exist on this exact live backend!
                const proofMembers =
                  rec.scope === "goal" ? (rec.goal_id ? [rec.goal_id] : []) : (rec.goal_ids ?? []);
                if (
                  rec.kill_id !== undefined &&
                  proofMembers.length > 0 &&
                  (await proveKillIdOnLiveBackend(
                    api,
                    proofMembers,
                    rec.kill_id,
                    trimmedLiveId,
                    tok.token,
                    ctx,
                  ))
                ) {
                  savePendingKill(
                    ctx.dataDir,
                    {
                      idempotency_key: rec.idempotency_key,
                      scope: rec.scope,
                      ...(rec.actor_role !== undefined ? { actor_role: rec.actor_role } : {}),
                      ...(rec.goal_id !== undefined ? { goal_id: rec.goal_id } : {}),
                      ...(rec.goal_ids !== undefined ? { goal_ids: rec.goal_ids } : {}),
                      kill_id: rec.kill_id,
                      api_url: recordedOrigin,
                      instance_id: trimmedLiveId,
                    },
                    ctx.stateFsOps,
                  );
                  const confirmed = await confirmKillMembers(proofMembers, tok.token, ctx, trimmedLiveId);
                  if (confirmed) {
                    deletePendingKill(ctx.dataDir, rec.idempotency_key);
                  } else {
                    anyUnconfirmed = true;
                  }
                  continue;
                }
                ctx.io.stderr(
                  `pending ${rec.idempotency_key}: missing bound instance_id (refusing blind POST on resume; record retained)\n`,
                );
                if (firstErrorCode === null) firstErrorCode = EXIT_CODES.USAGE_OR_INPUT;
                continue;
              }
            }
            // R15-02 (A1 #4): Ensure full directory chain + record file are strictly fsynced BEFORE
            // dispatching HTTP POST on `kill --resume` (closing the post-rename fsync failure window).
            ensurePendingKillDurable(ctx.dataDir, rec.idempotency_key, ctx.stateFsOps);
            const killOpts = rec.instance_id !== undefined ? { expectInstanceId: rec.instance_id } : undefined;
            if (rec.scope === "global") {
              const rawRes = await api.killAll(rec.idempotency_key, tok.token, undefined, killOpts);
              const res = validateKillAllReceipt(rawRes);
              if (!res) {
                ctx.io.stderr(
                  `pending ${rec.idempotency_key}: invalid global kill receipt on resume (record retained)\n`,
                );
                if (firstErrorCode === null) firstErrorCode = EXIT_CODES.UNEXPECTED;
                continue;
              }
              // R27-01 (A1 #1 / A2 #3): a bound instance requires a MATCHING receipt identity on resume
              // too — a headerless 202 (even with empty goal_ids and no recorded member set) is refused.
              if (rec.instance_id !== undefined && res.instance_id !== rec.instance_id) {
                ctx.io.stderr(
                  `pending ${rec.idempotency_key}: backend instance_id mismatch in kill receipt (recorded ${rec.instance_id}, received ${res.instance_id ?? "missing"}; record retained)\n`,
                );
                if (firstErrorCode === null) firstErrorCode = EXIT_CODES.UNEXPECTED;
                continue;
              }
              if (rec.kill_id !== undefined && res.kill_id !== rec.kill_id) {
                ctx.io.stderr(
                  `pending ${rec.idempotency_key}: kill_id mismatch on resume (recorded ${rec.kill_id}, received ${res.kill_id}; record retained)\n`,
                );
                if (firstErrorCode === null) firstErrorCode = EXIT_CODES.UNEXPECTED;
                continue;
              }
              if (rec.goal_ids !== undefined) {
                const recordedSet = new Set(rec.goal_ids);
                const returnedSet = new Set(res.goal_ids);
                const sameMembers =
                  recordedSet.size === returnedSet.size && [...recordedSet].every((id) => returnedSet.has(id));
                if (!sameMembers) {
                  ctx.io.stderr(
                    `pending ${rec.idempotency_key}: global kill goal_ids mismatch on resume (recorded ${rec.goal_ids.length} member(s), received ${res.goal_ids.length}; record retained)\n`,
                  );
                  if (firstErrorCode === null) firstErrorCode = EXIT_CODES.UNEXPECTED;
                  continue;
                }
              }
              memberIds = rec.goal_ids ?? res.goal_ids;
              resolvedInstanceId = rec.instance_id ?? res.instance_id;
              savePendingKill(
                ctx.dataDir,
                {
                  idempotency_key: rec.idempotency_key,
                  scope: rec.scope,
                  api_url: recordedOrigin,
                  ...(resolvedInstanceId !== undefined ? { instance_id: resolvedInstanceId } : {}),
                  actor_role: rec.actor_role ?? "admin",
                  kill_id: rec.kill_id ?? res.kill_id,
                  goal_ids: memberIds,
                },
                ctx.stateFsOps,
              );
            } else {
              if (!rec.goal_id) continue;
              const rawRes = await api.killGoal(rec.goal_id, rec.idempotency_key, tok.token, undefined, killOpts);
              const res = validateKillGoalReceipt(rawRes);
              if (!res) {
                ctx.io.stderr(`pending ${rec.idempotency_key}: invalid kill receipt on resume (record retained)\n`);
                if (firstErrorCode === null) firstErrorCode = EXIT_CODES.UNEXPECTED;
                continue;
              }
              if (
                rec.instance_id !== undefined &&
                res.instance_id !== undefined &&
                res.instance_id !== rec.instance_id
              ) {
                ctx.io.stderr(
                  `pending ${rec.idempotency_key}: backend instance_id mismatch in kill receipt (recorded ${rec.instance_id}, received ${res.instance_id}; record retained)\n`,
                );
                if (firstErrorCode === null) firstErrorCode = EXIT_CODES.UNEXPECTED;
                continue;
              }
              if (rec.kill_id !== undefined && res.kill_id !== rec.kill_id) {
                ctx.io.stderr(
                  `pending ${rec.idempotency_key}: kill_id mismatch on resume (recorded ${rec.kill_id}, received ${res.kill_id}; record retained)\n`,
                );
                if (firstErrorCode === null) firstErrorCode = EXIT_CODES.UNEXPECTED;
                continue;
              }
              memberIds = [rec.goal_id];
              resolvedInstanceId = rec.instance_id ?? res.instance_id;
              savePendingKill(
                ctx.dataDir,
                {
                  idempotency_key: rec.idempotency_key,
                  scope: rec.scope,
                  goal_id: rec.goal_id,
                  api_url: recordedOrigin,
                  ...(resolvedInstanceId !== undefined ? { instance_id: resolvedInstanceId } : {}),
                  actor_role: rec.actor_role ?? (tok.role === "admin" ? "admin" : "operator"),
                  kill_id: rec.kill_id ?? res.kill_id,
                },
                ctx.stateFsOps,
              );
            }
          } catch (err) {
            // R27-01 (A2 #3): POST-phase errors ONLY. Accept ONLY a verified post-registration 503 whose
            // instance identity matches the bound record; never persist an unverified kill_id, and always
            // preserve the recorded member set (spread rec).
            if (
              err instanceof ApiHttpError &&
              err.status === 503 &&
              err.killId &&
              KILL_ID_RE.test(err.killId) &&
              (rec.kill_id === undefined || rec.kill_id === err.killId) &&
              (rec.instance_id === undefined || err.instanceId === rec.instance_id)
            ) {
              savePendingKill(
                ctx.dataDir,
                { ...rec, api_url: recordedOrigin, kill_id: err.killId },
                ctx.stateFsOps,
              );
            }
            const errCode = handleApiError(err, ctx.io);
            if (firstErrorCode === null) firstErrorCode = errCode;
            continue;
          }
          // R27-01 (A2 #3): confirmation reads are a SEPARATE phase — a confirmation-read error must
          // NEVER overwrite the persisted member set or the verified receipt kill_id.
          try {
            const confirmed = await confirmKillMembers(memberIds, tok.token, ctx, resolvedInstanceId);
            if (confirmed) {
              deletePendingKill(ctx.dataDir, rec.idempotency_key);
            } else {
              anyUnconfirmed = true;
            }
          } catch (err) {
            const errCode = handleApiError(err, ctx.io);
            if (firstErrorCode === null) firstErrorCode = errCode;
          }
        }
        if (anyUnconfirmed) return EXIT_CODES.NOT_CONFIRMED_IN_TIME;
        return firstErrorCode ?? EXIT_CODES.SUCCESS;
      }

      if (isAll) {
        const tok = resolveToken(ctx.env, "admin");
        if ("missing" in tok) {
          ctx.io.stderr(`${tok.missing} required\n`);
          return EXIT_CODES.AUTH_FAILED;
        }
        const api = ctx.getApiClient();
        const key = `cli-kill-all-${ulid()}`;
        let targetInstanceId: string | undefined;
        let res: KillAllApiResult;
        try {
          // R14-01 (A1 Imp #1 / A2 Imp #1): Probe read-only /healthz FIRST (zero server mutation) so an unreachable
          // or headerless /healthz NEVER strands an unbound `unsubmitted` record on disk!
          if (api.probeInstanceId) {
            const probed = await api.probeInstanceId();
            if (typeof probed !== "string" || probed.trim().length === 0) {
              ctx.io.stderr(
                "error: backend did not provide valid x-cimedic-instance-id (refusing mutating kill; 0 POSTs sent)\n",
              );
              return probed === undefined ? EXIT_CODES.API_UNREACHABLE : EXIT_CODES.UNEXPECTED;
            }
            targetInstanceId = probed.trim();
          }
          // R14-01 (A1 #5 / A2 #3): Durably persist bound pending-kill record (file + newly created dirs + parent
          // dir fsync after renameSync) BEFORE issuing HTTP POST. Any fsync error aborts with 0 POSTs!
          savePendingKill(
            ctx.dataDir,
            {
              idempotency_key: key,
              scope: "global",
              actor_role: "admin",
              api_url: currentApiUrl,
              ...(targetInstanceId !== undefined ? { instance_id: targetInstanceId } : {}),
            },
            ctx.stateFsOps,
          );
          const rawRes = await api.killAll(
            key,
            tok.token,
            undefined,
            targetInstanceId !== undefined ? { expectInstanceId: targetInstanceId } : undefined,
          );
          const validated = validateKillAllReceipt(rawRes);
          if (!validated) {
            ctx.io.stderr("error: invalid global kill receipt (pending record retained)\n");
            return EXIT_CODES.UNEXPECTED;
          }
          // R27-01 (A1 #1 / A2 #3): a bound instance requires a MATCHING receipt identity — a headerless
          // 202 (even with empty goal_ids) is refused so a substitute service can never confirm a stop.
          if (targetInstanceId !== undefined && validated.instance_id !== targetInstanceId) {
            ctx.io.stderr("error: backend instance_id mismatch in kill receipt (pending record retained)\n");
            return EXIT_CODES.UNEXPECTED;
          }
          res = validated;
        } catch (err) {
          // R27-01 (A2 #3): POST-phase errors ONLY. Accept ONLY a verified post-registration 503 whose
          // instance identity matches the bound target; never persist an unverified kill_id.
          if (
            err instanceof ApiHttpError &&
            err.status === 503 &&
            err.killId &&
            KILL_ID_RE.test(err.killId) &&
            (targetInstanceId === undefined || err.instanceId === targetInstanceId)
          ) {
            savePendingKill(
              ctx.dataDir,
              {
                idempotency_key: key,
                scope: "global",
                actor_role: "admin",
                api_url: currentApiUrl,
                ...(targetInstanceId !== undefined ? { instance_id: targetInstanceId } : {}),
                kill_id: err.killId,
              },
              ctx.stateFsOps,
            );
          }
          return handleApiError(err, ctx.io);
        }
        const confirmedInstanceId = targetInstanceId ?? res.instance_id;
        savePendingKill(
          ctx.dataDir,
          {
            idempotency_key: key,
            scope: "global",
            actor_role: "admin",
            api_url: currentApiUrl,
            ...(confirmedInstanceId !== undefined ? { instance_id: confirmedInstanceId } : {}),
            kill_id: res.kill_id,
            goal_ids: res.goal_ids,
          },
          ctx.stateFsOps,
        );
        // R27-01 (A2 #3): confirmation reads are a SEPARATE phase — a confirmation-read error must NEVER
        // overwrite the already-persisted member set or the verified receipt kill_id.
        try {
          const confirmed = await confirmKillMembers(res.goal_ids, tok.token, ctx, confirmedInstanceId);
          if (confirmed) {
            deletePendingKill(ctx.dataDir, key);
            return EXIT_CODES.SUCCESS;
          }
          return EXIT_CODES.NOT_CONFIRMED_IN_TIME;
        } catch (err) {
          return handleApiError(err, ctx.io);
        }
      }

      const goalId = parsed.positional[0] ?? readLastGoal(ctx.dataDir);
      if (!goalId) {
        ctx.io.stderr("no goal id given and no last goal recorded\n");
        return EXIT_CODES.USAGE_OR_INPUT;
      }
      // R24-01 (A2 #1): validate BEFORE probeInstanceId, BEFORE writing pending-kill, and BEFORE any HTTP
      // request so a path-traversal id can never normalize into the global /v1/kill (0 POSTs on invalid input).
      if (!GOAL_ID_RE.test(goalId)) {
        ctx.io.stderr(`invalid goal id: ${stripTerminalControl(goalId)}\n`);
        return EXIT_CODES.USAGE_OR_INPUT;
      }
      const tok = resolveToken(ctx.env, "operator");
      if ("missing" in tok) {
        ctx.io.stderr(`${tok.missing} required\n`);
        return EXIT_CODES.AUTH_FAILED;
      }
      const actorRole: "operator" | "admin" = tok.role === "admin" ? "admin" : "operator";
      const api = ctx.getApiClient();
      const key = `cli-kill-${ulid()}`;
      let targetInstanceId: string | undefined;
      try {
        if (api.probeInstanceId) {
          const probed = await api.probeInstanceId();
          if (typeof probed !== "string" || probed.trim().length === 0) {
            ctx.io.stderr(
              "error: backend did not provide valid x-cimedic-instance-id (refusing mutating kill; 0 POSTs sent)\n",
            );
            return probed === undefined ? EXIT_CODES.API_UNREACHABLE : EXIT_CODES.UNEXPECTED;
          }
          targetInstanceId = probed.trim();
        }
        savePendingKill(
          ctx.dataDir,
          {
            idempotency_key: key,
            scope: "goal",
            actor_role: actorRole,
            goal_id: goalId,
            api_url: currentApiUrl,
            ...(targetInstanceId !== undefined ? { instance_id: targetInstanceId } : {}),
          },
          ctx.stateFsOps,
        );
      } catch (err) {
        return handleApiError(err, ctx.io);
      }

      // Step 1: POST kill — ONLY a 404 on the POST itself deletes the pending record (A2 C7).
      let killRes: { readonly kill_id: string; readonly instance_id?: string };
      try {
        const rawKillRes = await api.killGoal(
          goalId,
          key,
          tok.token,
          undefined,
          targetInstanceId !== undefined ? { expectInstanceId: targetInstanceId } : undefined,
        );
        const validated = validateKillGoalReceipt(rawKillRes);
        if (!validated) {
          ctx.io.stderr("error: invalid kill receipt (pending record retained)\n");
          return EXIT_CODES.UNEXPECTED;
        }
        if (
          targetInstanceId !== undefined &&
          validated.instance_id !== undefined &&
          validated.instance_id !== targetInstanceId
        ) {
          ctx.io.stderr("error: backend instance_id mismatch in kill receipt (pending record retained)\n");
          return EXIT_CODES.UNEXPECTED;
        }
        killRes = validated;
      } catch (err) {
        // R26-02 (A1 #2 / A2 #4): NEVER delete the pending-kill resume key on an HTTP 404. A 404 could
        // come from a proxy or a wrong service on the port, and the current protocol has no verifiable
        // unknown-Goal refusal receipt. Per C7-KILL-03 the key is kept until confirmed cleanup (exit 0).
        return handleApiError(err, ctx.io);
      }

      // Step 2: Persist accepted kill_id + actor_role + api_url + instance_id; any subsequent confirmation read
      // failure (including 404 or 503) MUST preserve the pending record so --resume can confirm it!
      const confirmedInstanceId = targetInstanceId ?? killRes.instance_id;
      savePendingKill(
        ctx.dataDir,
        {
          idempotency_key: key,
          scope: "goal",
          actor_role: actorRole,
          goal_id: goalId,
          api_url: currentApiUrl,
          ...(confirmedInstanceId !== undefined ? { instance_id: confirmedInstanceId } : {}),
          kill_id: killRes.kill_id,
        },
        ctx.stateFsOps,
      );
      try {
        const confirmed = await confirmKillMembers([goalId], tok.token, ctx, confirmedInstanceId);
        if (confirmed) {
          deletePendingKill(ctx.dataDir, key);
          return EXIT_CODES.SUCCESS;
        }
        return EXIT_CODES.NOT_CONFIRMED_IN_TIME;
      } catch (err) {
        return handleApiError(err, ctx.io);
      }
    },
  });

  registry.register({
    name: "trace",
    summary: "Export or verify a Goal trace (trace <goal_id> [--out <dir>] [--verify] [--expect-head <h>])",
    async run(args, ctx) {
      return runTraceCommand(args, ctx, false);
    },
  });

  registry.register({
    name: "verify-trace",
    summary: "Independently verify a Goal trace from API or local trace.jsonl",
    async run(args, ctx) {
      return runTraceCommand(args, ctx, true);
    },
  });

  registry.register({
    name: "factories",
    summary: "List all compiled port factories and registered kinds for both composition roots",
    async run(_args, ctx) {
      const isTest = ctx.env["NODE_ENV"] === "test";
      for (const [root, factories] of Object.entries(ctx.compositionRoots)) {
        ctx.io.stdout(`[${root}]\n`);
        for (const [name, factory] of Object.entries(factories)) {
          const kinds = factory.kinds();
          const formattedKinds = kinds.map((k) => (k === "fake" && !isTest ? "fake (test only)" : k)).join(", ");
          ctx.io.stdout(`  ${name}: ${formattedKinds}\n`);
          for (const k of kinds) {
            ctx.io.stdout(`    ${name} ${k}\n`);
          }
        }
      }
      return EXIT_CODES.SUCCESS;
    },
  });

  return registry;
}

export async function runCli(argv: string[], options: CliRunOptions): Promise<number> {
  const registry = options.registry ?? createDefaultCommandRegistry();
  const cmdName = argv[0];
  if (!cmdName || cmdName === "--help" || cmdName === "-h" || cmdName === "help") {
    options.io.stdout(renderHelpText(registry.list().map((c) => ({ name: c.name, summary: c.summary }))));
    return EXIT_CODES.SUCCESS;
  }

  const command = registry.get(cmdName);
  if (!command) {
    options.io.stderr(`unknown command: ${cmdName}\n`);
    return EXIT_CODES.USAGE_OR_INPUT;
  }

  if (!options.skipClientConfigValidation && cmdName !== "factories") {
    const cfgCheck = resolveClientCliConfig(options.env, options.cwd);
    if (!cfgCheck.ok) {
      options.io.stderr(`invalid config: ${cfgCheck.error}\n`);
      return EXIT_CODES.CONFIG_ERROR;
    }
  }

  const resolvedApiUrl = resolveCliApiUrl(options.env, options.cwd, options.apiUrl);
  const canonicalApiUrl = canonicalizeApiUrl(resolvedApiUrl);
  if (canonicalApiUrl === null) {
    options.io.stderr(
      "invalid api_url (must be http(s)://host[:port][/path] without userinfo, query, or fragment)\n",
    );
    return EXIT_CODES.CONFIG_ERROR;
  }
  let cachedApi: ApiClient | undefined = options.apiClient;
  const getApiClient = (): ApiClient => {
    if (!cachedApi) {
      cachedApi = ApiClientFactory.create("http", {
        baseUrl: canonicalApiUrl,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      }).port;
    }
    return cachedApi;
  };

  const dataDir = options.dataDir ?? resolveCliDataDir(options.env, options.cwd);
  const ctx: CliContext = {
    env: options.env,
    cwd: options.cwd,
    io: options.io,
    getApiClient,
    apiUrl: canonicalApiUrl,
    dataDir,
    pollIntervalMs: options.pollIntervalMs ?? 1000,
    killConfirmTimeoutMs: options.killConfirmTimeoutMs ?? 15_000,
    now: options.now ?? (() => Date.now()),
    compositionRoots: options.compositionRoots ?? {
      "src/cli-main.ts": {
        ApiClientFactory,
      },
    },
    ...(options.localCiHandler ? { localCiHandler: options.localCiHandler } : {}),
    ...(options.stateFsOps ? { stateFsOps: options.stateFsOps } : {}),
  };

  try {
    return await command.run(argv.slice(1), ctx);
  } catch (err) {
    return handleApiError(err, options.io);
  }
}
