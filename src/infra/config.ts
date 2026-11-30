// Configuration merge: defaults < config.yaml < environment.
// Secrets never come from the file. Empty string means unset.
// The host applies flag policy (flags.ts) before refuseHost().
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

declare module "node:fs" {
  export function readSync(
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number | null,
  ): number;
}

declare const Buffer: {
  from(bytes: Uint8Array): { toString(encoding: "utf8"): string };
};
import { hostname } from "node:os";
import { parse as parseYaml } from "yaml";
import { validator } from "../shared-kernel/index.js";

export const FLAG_NAMES = [
  "worker.real",
  "sandbox.container",
  "review.llm",
  "trigger.github",
  "workflow.large",
  "telemetry.otlp",
] as const;

export type FlagName = (typeof FLAG_NAMES)[number];

export class ConfigError extends Error {
  readonly exitCode = 78;
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface Config {
  max_workers: number;
  max_active_goals: number;
  scheduler_concurrency: number;
  api_port: number;
  store: string;
  llm_provider: string;
  worker_kind: string;
  worker_max_budget_usd: string;
  claude_bin: string;
  egress_proxy_url: string;
  api_bind: string;
  api_url: string;
  allow_non_loopback: boolean;
  metrics_bind: string;
  fixtures_root: string;
  data_dir: string;
  log_level: string;
  host_id: string;
  flags: Record<FlagName, boolean>;
  llm_model?: string;
  script_path?: string;
  worker_model?: string;
  worker_image?: string;
  otel_exporter_otlp_endpoint?: string;
  test_fault?: string;
  test_pause_dir?: string;
  test_trigger_timeout_s?: number;
  test_llm_base_url?: string;
  test_onboarding_limit_s?: number;
  test_trap_run_limit_s?: number;
  test_time_scale?: number;
  test_inprocess_turn_timeout_factor?: number;
  test_progress_interval_s?: number;
}

export type LoadResult = { ok: true; config: Config } | { ok: false; errors: string[] };

type Env = Record<string, string | undefined>;
type Bag = Record<string, string | number | boolean>;

interface Field {
  env: string;
  yaml: string;
  kind: "int" | "bool" | "text" | "enum" | "budget" | "scale";
  def?: string | number | boolean;
  min?: number;
  max?: number;
  minLen?: number;
  maxLen?: number;
  values?: readonly string[];
  pattern?: RegExp;
  testOnly?: boolean;
  /** `http` allows only http://. `any` allows http:// and https://. */
  url?: "http" | "any";
}

const FIELDS: readonly Field[] = [
  { env: "CIMEDIC_STORE", yaml: "store", kind: "enum", values: ["postgres", "sqlite"], def: "postgres" },
  { env: "CIMEDIC_LLM_PROVIDER", yaml: "llm_provider", kind: "enum", values: ["anthropic", "openai", "deepseek", "scripted"] },
  { env: "CIMEDIC_LLM_MODEL", yaml: "llm_model", kind: "text", minLen: 1, maxLen: 100 },
  { env: "CIMEDIC_SCRIPT_PATH", yaml: "script_path", kind: "text", minLen: 1 },
  { env: "CIMEDIC_WORKER_KIND", yaml: "worker_kind", kind: "enum", values: ["claude-code", "codex"], def: "claude-code" },
  { env: "CIMEDIC_WORKER_MODEL", yaml: "worker_model", kind: "text", minLen: 1, maxLen: 100 },
  { env: "CIMEDIC_WORKER_MAX_BUDGET_USD", yaml: "worker_max_budget_usd", kind: "budget", def: "2.00" },
  { env: "CIMEDIC_CLAUDE_BIN", yaml: "claude_bin", kind: "text", def: "claude", minLen: 1 },
  { env: "CIMEDIC_WORKER_IMAGE", yaml: "worker_image", kind: "text", pattern: /^[^@\s]+@sha256:[0-9a-f]{64}$/ },
  { env: "CIMEDIC_EGRESS_PROXY_URL", yaml: "egress_proxy_url", kind: "text", def: "http://egress-proxy:3128", url: "http" },
  { env: "CIMEDIC_API_BIND", yaml: "api_bind", kind: "text", def: "127.0.0.1", minLen: 1 },
  { env: "CIMEDIC_API_PORT", yaml: "api_port", kind: "int", def: 8787, min: 1024, max: 65535 },
  { env: "CIMEDIC_API_URL", yaml: "api_url", kind: "text", def: "http://127.0.0.1:8787", url: "any" },
  { env: "CIMEDIC_ALLOW_NON_LOOPBACK", yaml: "allow_non_loopback", kind: "bool", def: false },
  { env: "CIMEDIC_METRICS_BIND", yaml: "metrics_bind", kind: "text", def: "127.0.0.1:9464", minLen: 1 },
  { env: "CIMEDIC_MAX_WORKERS", yaml: "max_workers", kind: "int", def: 2, min: 1, max: 16 },
  { env: "CIMEDIC_MAX_ACTIVE_GOALS", yaml: "max_active_goals", kind: "int", def: 5, min: 1, max: 100 },
  { env: "CIMEDIC_SCHEDULER_CONCURRENCY", yaml: "scheduler_concurrency", kind: "int", def: 4, min: 1, max: 16 },
  { env: "CIMEDIC_FIXTURES_ROOT", yaml: "fixtures_root", kind: "text", def: "./fixtures", minLen: 1 },
  { env: "CIMEDIC_DATA_DIR", yaml: "data_dir", kind: "text", def: "./data", minLen: 1 },
  { env: "CIMEDIC_LOG_LEVEL", yaml: "log_level", kind: "enum", values: ["debug", "info", "warn", "error"], def: "info" },
  { env: "CIMEDIC_HOST_ID", yaml: "host_id", kind: "text", pattern: /^[a-z0-9-]{1,64}$/ },
  { env: "OTEL_EXPORTER_OTLP_ENDPOINT", yaml: "otel_exporter_otlp_endpoint", kind: "text", url: "any" },
  { env: "CIMEDIC_TEST_FAULT", yaml: "test_fault", kind: "text", minLen: 1, testOnly: true },
  { env: "CIMEDIC_TEST_PAUSE_DIR", yaml: "test_pause_dir", kind: "text", minLen: 1, testOnly: true },
  { env: "CIMEDIC_TEST_TRIGGER_TIMEOUT_S", yaml: "test_trigger_timeout_s", kind: "int", min: 0, max: 86400, testOnly: true },
  { env: "CIMEDIC_TEST_LLM_BASE_URL", yaml: "test_llm_base_url", kind: "text", url: "any", testOnly: true },
  { env: "CIMEDIC_TEST_ONBOARDING_LIMIT_S", yaml: "test_onboarding_limit_s", kind: "int", min: 1, max: 86400, testOnly: true },
  { env: "CIMEDIC_TEST_TRAP_RUN_LIMIT_S", yaml: "test_trap_run_limit_s", kind: "int", min: 1, max: 86400, testOnly: true },
  { env: "CIMEDIC_TEST_TIME_SCALE", yaml: "test_time_scale", kind: "scale", def: 1, testOnly: true },
  { env: "CIMEDIC_TEST_INPROCESS_TURN_TIMEOUT_FACTOR", yaml: "test_inprocess_turn_timeout_factor", kind: "int", def: 1, min: 1, max: 1000, testOnly: true },
  { env: "CIMEDIC_TEST_PROGRESS_INTERVAL_S", yaml: "test_progress_interval_s", kind: "int", def: 30, min: 1, max: 30, testOnly: true },
  { env: "CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED", yaml: "local_ci_allow_unconfined", kind: "bool" },
];

const SECRETS: readonly { env: string; yaml: string; min: number; token?: boolean }[] = [
  { env: "DATABASE_URL", yaml: "database_url", min: 8 },
  { env: "MIGRATION_DATABASE_URL", yaml: "migration_database_url", min: 8 },
  { env: "ANTHROPIC_API_KEY", yaml: "anthropic_api_key", min: 20 },
  { env: "OPENAI_API_KEY", yaml: "openai_api_key", min: 20 },
  { env: "DEEPSEEK_API_KEY", yaml: "deepseek_api_key", min: 20 },
  { env: "CIMEDIC_TOKEN_VIEWER", yaml: "token_viewer", min: 32, token: true },
  { env: "CIMEDIC_TOKEN_OPERATOR", yaml: "token_operator", min: 32, token: true },
  { env: "CIMEDIC_TOKEN_ADMIN", yaml: "token_admin", min: 32, token: true },
];

const KNOWN_CIMEDIC = new Set<string>([
  "CIMEDIC_CONFIG",
  ...FIELDS.filter((field) => field.env.startsWith("CIMEDIC_")).map((field) => field.env),
  ...SECRETS.filter((secret) => secret.env.startsWith("CIMEDIC_")).map((secret) => secret.env),
]);

const KNOWN_YAML = new Set<string>([...FIELDS.map((field) => field.yaml), "flags"]);
const SECRET_YAML = new Set(SECRETS.map((secret) => secret.yaml));

/** Non-test config and secret env names. Docs-check uses this live list when it is exported. */
export const CONFIG_KEYS: readonly string[] = [
  "CIMEDIC_CONFIG",
  ...FIELDS.filter((field) => !field.testOnly).map((field) => field.env),
  ...SECRETS.map((secret) => secret.env),
];

/** Test-only keys documented in docs/TESTING.md, never in `.env.example`. */
export const TEST_KEYS: readonly string[] = FIELDS.filter((field) => field.testOnly).map((field) => field.env);

/**
 * Secret env names, including Compose passwords that are not host config fields.
 * Every value in `.env.example` must stay empty.
 */
export const SECRET_KEYS: readonly string[] = [
  ...SECRETS.map((secret) => secret.env),
  "PG_OWNER_PASSWORD",
  "PG_APP_PASSWORD",
];

function fail(message: string): LoadResult {
  return { ok: false, errors: [message] };
}

function present(value: string | undefined): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  return value;
}

function isFlag(name: string): name is FlagName {
  return (FLAG_NAMES as readonly string[]).includes(name);
}

function flagEnv(name: string): string {
  return `CIMEDIC_FLAG_${name.toUpperCase().replaceAll(".", "_")}`;
}

function utf8Bytes(value: string): number {
  let count = 0;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x7f) count += 1;
    else if (code <= 0x7ff) count += 2;
    else if (code <= 0xffff) count += 3;
    else count += 4;
  }
  return count;
}

function defaultHostId(): string {
  const raw = `${hostname()}-${process.pid}`.toLowerCase().replace(/[^a-z0-9-]/g, "");
  const trimmed = raw.slice(0, 64);
  return trimmed.length > 0 ? trimmed : "host";
}

function parseDoc(text: string): { ok: true; doc: Record<string, unknown> } | { ok: false } {
  if (text.trim() === "") return { ok: true, doc: {} };
  try {
    const value: unknown = parseYaml(text);
    if (value == null) return { ok: true, doc: {} };
    if (typeof value !== "object" || Array.isArray(value)) return { ok: false };
    return { ok: true, doc: value as Record<string, unknown> };
  } catch {
    return { ok: false };
  }
}

function parseIntStrict(raw: unknown): number | undefined {
  if (typeof raw === "number") return Number.isSafeInteger(raw) ? raw : undefined;
  if (typeof raw === "string" && /^-?[0-9]+$/.test(raw)) {
    const value = Number(raw);
    return Number.isSafeInteger(value) ? value : undefined;
  }
  return undefined;
}

function parseBool(raw: unknown): boolean | undefined {
  if (typeof raw === "boolean") return raw;
  if (raw === "true") return true;
  if (raw === "false") return false;
  return undefined;
}

function parseBudget(raw: unknown): string | undefined {
  let text: string | undefined;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    text = raw.toFixed(2);
    if (Math.abs(raw - Number(text)) > 1e-9) return undefined;
  } else if (typeof raw === "string") {
    text = raw;
  }
  if (text === undefined || !/^\d+\.\d{2}$/.test(text)) return undefined;
  const cents = Math.round(Number(text) * 100);
  if (cents < 10 || cents > 2000) return undefined;
  return text;
}

function parseScale(raw: unknown): number | undefined {
  const value = typeof raw === "number" ? raw : typeof raw === "string" && /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw) ? Number(raw) : undefined;
  if (value === undefined || !(value > 0 && value <= 1)) return undefined;
  return value;
}

function urlOk(value: string, kind: "http" | "any"): boolean {
  if (kind === "http") return /^http:\/\/\S+$/.test(value);
  return /^https?:\/\/\S+$/.test(value);
}

function parseField(field: Field, raw: unknown): { ok: true; value: string | number | boolean } | { ok: false } {
  if (field.kind === "int") {
    const value = parseIntStrict(raw);
    if (value === undefined) return { ok: false };
    if (field.min !== undefined && value < field.min) return { ok: false };
    if (field.max !== undefined && value > field.max) return { ok: false };
    return { ok: true, value };
  }
  if (field.kind === "bool") {
    const value = parseBool(raw);
    return value === undefined ? { ok: false } : { ok: true, value };
  }
  if (field.kind === "budget") {
    const value = parseBudget(raw);
    return value === undefined ? { ok: false } : { ok: true, value };
  }
  if (field.kind === "scale") {
    const value = parseScale(raw);
    return value === undefined ? { ok: false } : { ok: true, value };
  }
  if (field.kind === "enum") {
    if (typeof raw !== "string" || !field.values?.includes(raw)) return { ok: false };
    return { ok: true, value: raw };
  }
  if (typeof raw !== "string") return { ok: false };
  if (field.minLen !== undefined && raw.length < field.minLen) return { ok: false };
  if (field.maxLen !== undefined && raw.length > field.maxLen) return { ok: false };
  if (field.pattern && !field.pattern.test(raw)) return { ok: false };
  if (field.url && !urlOk(raw, field.url)) return { ok: false };
  return { ok: true, value: raw };
}

function hostOf(value: string): string | null {
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    if (end < 2 || !value.slice(end + 1).startsWith(":")) return null;
    const port = value.slice(end + 2);
    if (!/^[0-9]+$/.test(port)) return null;
    return value.slice(1, end);
  }
  const index = value.lastIndexOf(":");
  if (index <= 0) return null;
  const port = value.slice(index + 1);
  if (!/^[0-9]+$/.test(port)) return null;
  return value.slice(0, index);
}

/** One non-blocking read of a regular file. Symlinks, fifos, and files over 1 MiB fail closed. */
function readBounded(path: string): string | undefined {
  let fd: number | undefined;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    fd = openSync(path, flags);
    const info = fstatSync(fd);
    if (!info.isFile() || !Number.isSafeInteger(info.size) || info.size < 0 || info.size > 1024 * 1024) {
      return undefined;
    }
    if (info.size === 0) return "";
    const bytes = new Uint8Array(info.size);
    let got = 0;
    while (got < bytes.length) {
      const n = readSync(fd, bytes, got, bytes.length - got, null);
      if (n <= 0) return undefined;
      got += n;
    }
    return Buffer.from(bytes).toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // The descriptor is already closed.
      }
    }
  }
}

function scriptOk(path: string): boolean {
  const text = readBounded(path);
  if (text === undefined) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return false;
  }
  return validator("testing/script.v1.schema.json")(parsed).ok;
}

function mustString(values: Bag, key: string): string | undefined {
  const value = values[key];
  return typeof value === "string" ? value : undefined;
}

function mustNumber(values: Bag, key: string): number | undefined {
  const value = values[key];
  return typeof value === "number" ? value : undefined;
}

function mustBoolean(values: Bag, key: string): boolean | undefined {
  const value = values[key];
  return typeof value === "boolean" ? value : undefined;
}

function buildConfig(values: Bag, flags: Record<FlagName, boolean>): Config | undefined {
  const maxWorkers = mustNumber(values, "max_workers");
  const maxActive = mustNumber(values, "max_active_goals");
  const concurrency = mustNumber(values, "scheduler_concurrency");
  const apiPort = mustNumber(values, "api_port");
  const store = mustString(values, "store");
  const provider = mustString(values, "llm_provider");
  const workerKind = mustString(values, "worker_kind");
  const budget = mustString(values, "worker_max_budget_usd");
  const claudeBin = mustString(values, "claude_bin");
  const egress = mustString(values, "egress_proxy_url");
  const apiBind = mustString(values, "api_bind");
  const apiUrl = mustString(values, "api_url");
  const allow = mustBoolean(values, "allow_non_loopback");
  const metrics = mustString(values, "metrics_bind");
  const fixtures = mustString(values, "fixtures_root");
  const dataDir = mustString(values, "data_dir");
  const logLevel = mustString(values, "log_level");
  const hostId = mustString(values, "host_id");
  if (
    maxWorkers === undefined || maxActive === undefined || concurrency === undefined || apiPort === undefined ||
    store === undefined || provider === undefined || workerKind === undefined || budget === undefined ||
    claudeBin === undefined || egress === undefined || apiBind === undefined || apiUrl === undefined ||
    allow === undefined || metrics === undefined || fixtures === undefined || dataDir === undefined ||
    logLevel === undefined || hostId === undefined
  ) {
    return undefined;
  }
  const config: Config = {
    max_workers: maxWorkers,
    max_active_goals: maxActive,
    scheduler_concurrency: concurrency,
    api_port: apiPort,
    store,
    llm_provider: provider,
    worker_kind: workerKind,
    worker_max_budget_usd: budget,
    claude_bin: claudeBin,
    egress_proxy_url: egress,
    api_bind: apiBind,
    api_url: apiUrl,
    allow_non_loopback: allow,
    metrics_bind: metrics,
    fixtures_root: fixtures,
    data_dir: dataDir,
    log_level: logLevel,
    host_id: hostId,
    flags,
  };
  const optionalText = [
    "llm_model",
    "script_path",
    "worker_model",
    "worker_image",
    "otel_exporter_otlp_endpoint",
    "test_fault",
    "test_pause_dir",
    "test_llm_base_url",
  ] as const;
  for (const key of optionalText) {
    const value = mustString(values, key);
    if (value !== undefined) config[key] = value;
  }
  const optionalNumber = [
    "test_trigger_timeout_s",
    "test_onboarding_limit_s",
    "test_trap_run_limit_s",
    "test_time_scale",
    "test_inprocess_turn_timeout_factor",
    "test_progress_interval_s",
  ] as const;
  for (const key of optionalNumber) {
    const value = mustNumber(values, key);
    if (value !== undefined) config[key] = value;
  }
  return config;
}

/** Merge defaults, file text, and environment. `fileText` skips the disk read. */
export function loadConfig(env: Env, fileText?: string | null): LoadResult {
  let doc: Record<string, unknown> = {};
  if (typeof fileText === "string") {
    const parsed = parseDoc(fileText);
    if (!parsed.ok) return fail("config file invalid yaml");
    doc = parsed.doc;
  } else {
    const configPath = present(env["CIMEDIC_CONFIG"]);
    if (configPath) {
      const text = readBounded(configPath);
      if (text === undefined) return fail("config file unreadable");
      const parsed = parseDoc(text);
      if (!parsed.ok) return fail("config file invalid yaml");
      doc = parsed.doc;
    }
  }

  for (const key of Object.keys(doc)) {
    if (SECRET_YAML.has(key)) return fail(`secrets must come from environment: ${key}`);
    if (!KNOWN_YAML.has(key)) return fail(`unknown key ${key}`);
  }

  const fileFlags: Partial<Record<FlagName, boolean>> = {};
  if (Object.prototype.hasOwnProperty.call(doc, "flags")) {
    const rawFlags = doc["flags"];
    if (rawFlags === null || typeof rawFlags !== "object" || Array.isArray(rawFlags)) return fail("flags invalid");
    for (const [name, value] of Object.entries(rawFlags)) {
      if (!isFlag(name)) return fail(`unknown flag ${name}`);
      if (typeof value !== "boolean") return fail(`${flagEnv(name)} invalid`);
      fileFlags[name] = value;
    }
  }

  for (const [key, raw] of Object.entries(env)) {
    if (typeof raw !== "string" || raw.length === 0) continue;
    if (key.startsWith("CIMEDIC_FLAG_")) {
      const name = key.slice("CIMEDIC_FLAG_".length).toLowerCase().replaceAll("_", ".");
      if (!isFlag(name)) return fail(`unknown flag ${name}`);
      continue;
    }
    if (key.startsWith("CIMEDIC_") && !KNOWN_CIMEDIC.has(key)) return fail(`unknown key ${key}`);
  }

  const nodeEnv = present(env["NODE_ENV"]);
  const values: Bag = { host_id: defaultHostId() };
  for (const field of FIELDS) {
    if (field.def !== undefined) values[field.yaml] = field.def;
  }

  const apply = (field: Field, raw: unknown): LoadResult | undefined => {
    if (field.testOnly && nodeEnv !== "test") return fail(`test-only key ${field.env}`);
    const parsed = parseField(field, raw);
    if (!parsed.ok) return fail(`${field.env} invalid`);
    values[field.yaml] = parsed.value;
    return undefined;
  };

  for (const field of FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(doc, field.yaml)) continue;
    const outcome = apply(field, doc[field.yaml]);
    if (outcome) return outcome;
  }
  for (const field of FIELDS) {
    const raw = present(env[field.env]);
    if (raw === undefined) continue;
    const outcome = apply(field, raw);
    if (outcome) return outcome;
  }

  if (values["store"] === "sqlite") return fail("store sqlite not available");
  if (values["worker_kind"] === "codex") return fail("worker codex not implemented");
  if (!present(env["DATABASE_URL"])) return fail("DATABASE_URL required");
  if (!mustString(values, "llm_provider")) return fail("CIMEDIC_LLM_PROVIDER required");

  for (const secret of SECRETS) {
    const raw = present(env[secret.env]);
    if (raw === undefined) continue;
    const bytes = utf8Bytes(raw);
    if (bytes > 1024) return fail(`secret too long for redaction: ${secret.env}`);
    if (bytes < secret.min) {
      return fail(secret.token ? `${secret.yaml} too short` : `${secret.env} too short for redaction`);
    }
  }
  const tokens = SECRETS.filter((secret) => secret.token).flatMap((secret) => {
    const raw = present(env[secret.env]);
    return raw === undefined ? [] : [raw];
  });
  if (new Set(tokens).size !== tokens.length) return fail("tokens must be distinct");

  const bind = mustString(values, "api_bind");
  if (bind !== "127.0.0.1" && bind !== "::1" && values["allow_non_loopback"] !== true) {
    return fail("non-loopback bind requires CIMEDIC_ALLOW_NON_LOOPBACK=true");
  }
  const metrics = mustString(values, "metrics_bind") ?? "";
  const metricsHost = hostOf(metrics);
  if (!metricsHost) return fail("CIMEDIC_METRICS_BIND invalid");
  if (metricsHost !== "127.0.0.1" && metricsHost !== "::1") return fail("metrics bind must be loopback");

  if (values["llm_provider"] === "scripted") {
    const script = mustString(values, "script_path");
    // Set: this process's script. Unset: the per-goal fixture script (origin fixture only; C7).
    if (script && !scriptOk(script)) return fail("CIMEDIC_SCRIPT_PATH invalid");
  }

  const flags = {} as Record<FlagName, boolean>;
  for (const name of FLAG_NAMES) {
    flags[name] = false;
    const fromFile = fileFlags[name];
    if (fromFile !== undefined) flags[name] = fromFile;
    const raw = present(env[flagEnv(name)]);
    if (raw === undefined) continue;
    const parsed = parseBool(raw);
    if (parsed === undefined) return fail(`${flagEnv(name)} invalid`);
    flags[name] = parsed;
  }

  const config = buildConfig(values, flags);
  if (!config) return fail("config invalid");
  return { ok: true, config };
}

/**
 * Conditional keys checked only by the host, after flag policy.
 * `worker.real` key checks stay after the c6b refusal in createFlags, so C1 reports that refusal first.
 */
export function refuseHost(config: Config, env: Env): string | null {
  for (const secret of SECRETS) {
    if (!secret.token) continue;
    if (!present(env[secret.env])) return `${secret.env} required`;
  }
  if (config.llm_provider === "anthropic" && !present(env["ANTHROPIC_API_KEY"])) {
    return "ANTHROPIC_API_KEY required for provider anthropic";
  }
  if (config.llm_provider === "openai" && !present(env["OPENAI_API_KEY"])) {
    return "OPENAI_API_KEY required for provider openai";
  }
  if (config.llm_provider === "deepseek" && !present(env["DEEPSEEK_API_KEY"])) {
    return "DEEPSEEK_API_KEY required for provider deepseek";
  }
  if (config.llm_provider !== "scripted" && config.llm_model === undefined) return "CIMEDIC_LLM_MODEL required";
  if (config.flags["worker.real"]) {
    if (config.worker_model === undefined) return "CIMEDIC_WORKER_MODEL required";
    if (config.worker_kind === "claude-code" && !present(env["ANTHROPIC_API_KEY"])) {
      return "ANTHROPIC_API_KEY required for worker claude-code";
    }
  }
  if (config.flags["sandbox.container"] && config.worker_image === undefined) return "CIMEDIC_WORKER_IMAGE required";
  if (config.flags["telemetry.otlp"] && config.otel_exporter_otlp_endpoint === undefined) {
    return "OTEL_EXPORTER_OTLP_ENDPOINT required";
  }
  if (present(env["CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED"])) return "CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED is cli-only";
  return null;
}

export interface ConfigKeyRow {
  name: string;
  type: string;
  secret: boolean;
  def?: string | number | boolean;
}

/** Key table. `src/infra/config.ts` already occupies the module path; this is not `config/index.ts`. */
export function configKeyTable(): ConfigKeyRow[] {
  const rows: ConfigKeyRow[] = [{ name: "CIMEDIC_CONFIG", type: "text", secret: false }];
  for (const field of FIELDS) {
    const row: ConfigKeyRow = { name: field.env, type: field.kind, secret: false };
    if (field.def !== undefined) row.def = field.def;
    rows.push(row);
  }
  for (const secret of SECRETS) rows.push({ name: secret.env, type: "text", secret: true });
  return rows;
}

export function flagTable(): Array<{ name: FlagName; type: "boolean"; def: false }> {
  return FLAG_NAMES.map((name) => ({ name, type: "boolean" as const, def: false as const }));
}

/** One C1-LOG shaped line. Secret fields are `***` or `(unset)`, never the value. */
export function startupConfigLine(config: Config, env: Env): Record<string, unknown> {
  const view: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) view[key] = value;
  for (const secret of SECRETS) {
    view[secret.yaml] = present(env[secret.env]) ? "***" : "(unset)";
  }
  return {
    ts: new Date().toISOString(),
    level: "info",
    msg: "config",
    goal_id: null,
    task_id: null,
    trace_id: null,
    request_id: null,
    detail: { config: view },
  };
}
