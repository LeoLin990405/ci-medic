// C1-CFG-01, C1-CFG-02, C1-SEC-01 (specs/config-and-flags.md)
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { REPO_ROOT, requireFile, useTmpDirs } from "../../helpers/repo.js";
import { jsonLines } from "../../helpers/proc.js";
import { infra } from "../../helpers/sut.js";
import { SECRET_KEYS, aHostEnv, someTokens } from "../../helpers/builders.js";
import { hasStack, loadConfig, startHost, startHostUntilConfigLine, writeScript } from "../../helpers/host.js";
import { synth } from "../../helpers/synth.js";

const tmp = useTmpDirs();

function baseEnv(label: string, extra: Record<string, string> = {}) {
  const dir = tmp(label);
  const env: Record<string, string> = { ...aHostEnv(writeScript(dir)), ...extra };
  return { dir, env };
}

// ---------- C1-CFG-01a ----------
const CFG01A = "C1-CFG-01a layering and parsing";

it(`Scenario: ${CFG01A} [layers]`, async () => {
  const { dir, env } = baseEnv("cfg01a-layers");
  const file = join(dir, "config.yaml");
  writeFileSync(file, "max_workers: 3\n");
  const all = await loadConfig({ ...env, CIMEDIC_CONFIG: file, CIMEDIC_MAX_WORKERS: "4" }, "max_workers: 3\n");
  expect(all.ok && all.config.max_workers).toBe(4);
  const fileOnly = await loadConfig({ ...env, CIMEDIC_CONFIG: file }, "max_workers: 3\n");
  expect(fileOnly.ok && fileOnly.config.max_workers).toBe(3);
  const defaults = await loadConfig(env, null);
  expect(defaults.ok && defaults.config.max_workers).toBe(2);
});

it(`Scenario: ${CFG01A} [empty-string]`, async () => {
  const example = readFileSync(requireFile(".env.example"), "utf8");
  const fromExample: Record<string, string> = {};
  for (const line of example.split("\n")) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) fromExample[m[1] as string] = (m[2] as string).replace(/^"(.*)"$/, "$1");
  }
  expect(fromExample.ANTHROPIC_API_KEY, ".env.example lists ANTHROPIC_API_KEY with an empty value").toBe("");
  // v5 (#17, register D-5): test-only keys are documented for tests, never in .env.example.
  expect(Object.keys(fromExample).filter((k) => k.startsWith("CIMEDIC_TEST_"))).toEqual([]);
  const { env } = baseEnv("cfg01a-empty");
  const overlay = Object.fromEntries(
    ["DATABASE_URL", "CIMEDIC_LLM_PROVIDER", "CIMEDIC_SCRIPT_PATH", "CIMEDIC_TOKEN_VIEWER", "CIMEDIC_TOKEN_OPERATOR", "CIMEDIC_TOKEN_ADMIN"].map((k) => [k, env[k] as string]),
  );
  const merged = { ...fromExample, ...overlay };
  const r = await loadConfig(merged);
  expect(r, r.ok ? "" : r.message).toMatchObject({ ok: true });
  const createSecretProvider = await infra("createSecretProvider");
  expect(createSecretProvider(merged).get("ANTHROPIC_API_KEY")).toBeUndefined();
});

it(`Scenario: ${CFG01A} [empty-required]`, async () => {
  const { env } = baseEnv("cfg01a-empty-req", { DATABASE_URL: "" });
  const r = await loadConfig(env);
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.message).toContain("DATABASE_URL required");
});

it(`Scenario: ${CFG01A} [bad-int]`, async () => {
  for (const value of ["abc", "2.5", " 3"]) {
    const { env } = baseEnv("cfg01a-int", { CIMEDIC_MAX_WORKERS: value });
    const r = await loadConfig(env);
    expect(r.ok, JSON.stringify(value)).toBe(false);
    if (!r.ok) {
      expect(r.message).toContain("CIMEDIC_MAX_WORKERS");
      if (value.trim().length > 1) expect(r.message).not.toContain(value);
    }
  }
});

it(`Scenario: ${CFG01A} [bad-bool]`, async () => {
  const { env } = baseEnv("cfg01a-bool", { CIMEDIC_ALLOW_NON_LOOPBACK: "yes" });
  const r = await loadConfig(env);
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.message).toContain("CIMEDIC_ALLOW_NON_LOOPBACK");
});

it(`Scenario: ${CFG01A} [range]`, async () => {
  const { env } = baseEnv("cfg01a-range", { CIMEDIC_API_PORT: "80" });
  const r = await loadConfig(env);
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.message).toContain("CIMEDIC_API_PORT");
});

it(`Scenario: ${CFG01A} [valid-each]`, async () => {
  const { dir, env } = baseEnv("cfg01a-valid");
  const configFile = join(dir, "config.yaml");
  writeFileSync(configFile, "max_workers: 3\n");
  const t = someTokens("each");
  const valid: Record<string, Record<string, string>> = {
    CIMEDIC_CONFIG: { CIMEDIC_CONFIG: configFile },
    CIMEDIC_STORE: { CIMEDIC_STORE: "postgres" },
    DATABASE_URL: { DATABASE_URL: `postgres://app:${t.dbPassword}@127.0.0.1:5432/cimedic` },
    MIGRATION_DATABASE_URL: { MIGRATION_DATABASE_URL: `postgres://owner:${t.dbPassword}@127.0.0.1:5432/cimedic` },
    CIMEDIC_LLM_PROVIDER: { CIMEDIC_LLM_PROVIDER: "scripted" },
    CIMEDIC_LLM_MODEL: { CIMEDIC_LLM_MODEL: "model-for-tests" },
    CIMEDIC_SCRIPT_PATH: { CIMEDIC_SCRIPT_PATH: env.CIMEDIC_SCRIPT_PATH as string },
    ANTHROPIC_API_KEY: { ANTHROPIC_API_KEY: synth.anthropicKey("each") },
    OPENAI_API_KEY: { OPENAI_API_KEY: synth.openaiKey("each") },
    CIMEDIC_WORKER_KIND: { CIMEDIC_WORKER_KIND: "claude-code" },
    CIMEDIC_WORKER_MODEL: { CIMEDIC_WORKER_MODEL: "worker-model" },
    CIMEDIC_WORKER_MAX_BUDGET_USD: { CIMEDIC_WORKER_MAX_BUDGET_USD: "2.50" },
    CIMEDIC_CLAUDE_BIN: { CIMEDIC_CLAUDE_BIN: "claude" },
    CIMEDIC_WORKER_IMAGE: { CIMEDIC_WORKER_IMAGE: `registry.example.invalid/worker@sha256:${"a".repeat(64)}` },
    CIMEDIC_EGRESS_PROXY_URL: { CIMEDIC_EGRESS_PROXY_URL: "http://egress-proxy:3128" },
    CIMEDIC_API_BIND: { CIMEDIC_API_BIND: "::1" },
    CIMEDIC_API_PORT: { CIMEDIC_API_PORT: "8788" },
    CIMEDIC_API_URL: { CIMEDIC_API_URL: "http://127.0.0.1:8788" },
    CIMEDIC_ALLOW_NON_LOOPBACK: { CIMEDIC_ALLOW_NON_LOOPBACK: "false" },
    CIMEDIC_METRICS_BIND: { CIMEDIC_METRICS_BIND: "127.0.0.1:9465" },
    CIMEDIC_TOKEN_VIEWER: { CIMEDIC_TOKEN_VIEWER: t.viewer },
    CIMEDIC_TOKEN_OPERATOR: { CIMEDIC_TOKEN_OPERATOR: t.operator },
    CIMEDIC_TOKEN_ADMIN: { CIMEDIC_TOKEN_ADMIN: t.admin },
    CIMEDIC_MAX_WORKERS: { CIMEDIC_MAX_WORKERS: "16" },
    CIMEDIC_MAX_ACTIVE_GOALS: { CIMEDIC_MAX_ACTIVE_GOALS: "100" },
    CIMEDIC_SCHEDULER_CONCURRENCY: { CIMEDIC_SCHEDULER_CONCURRENCY: "1" },
    CIMEDIC_FIXTURES_ROOT: { CIMEDIC_FIXTURES_ROOT: "./fixtures" },
    CIMEDIC_DATA_DIR: { CIMEDIC_DATA_DIR: join(dir, "data") },
    CIMEDIC_LOG_LEVEL: { CIMEDIC_LOG_LEVEL: "debug" },
    CIMEDIC_HOST_ID: { CIMEDIC_HOST_ID: "host-a1" },
    OTEL_EXPORTER_OTLP_ENDPOINT: { OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318" },
    CIMEDIC_FLAG_WORKFLOW_LARGE: { CIMEDIC_FLAG_WORKFLOW_LARGE: "true" },
    CIMEDIC_TEST_FAULT: { NODE_ENV: "test", CIMEDIC_TEST_FAULT: "sched.before_tx_commit" },
    CIMEDIC_TEST_PAUSE_DIR: { NODE_ENV: "test", CIMEDIC_TEST_PAUSE_DIR: join(dir, "pause") },
    CIMEDIC_TEST_TRIGGER_TIMEOUT_S: { NODE_ENV: "test", CIMEDIC_TEST_TRIGGER_TIMEOUT_S: "5" },
    CIMEDIC_TEST_LLM_BASE_URL: { NODE_ENV: "test", CIMEDIC_TEST_LLM_BASE_URL: "http://127.0.0.1:9999" },
    CIMEDIC_TEST_ONBOARDING_LIMIT_S: { NODE_ENV: "test", CIMEDIC_TEST_ONBOARDING_LIMIT_S: "900" },
    CIMEDIC_TEST_TRAP_RUN_LIMIT_S: { NODE_ENV: "test", CIMEDIC_TEST_TRAP_RUN_LIMIT_S: "600" },
    CIMEDIC_TEST_TIME_SCALE: { NODE_ENV: "test", CIMEDIC_TEST_TIME_SCALE: "0.5" },
    CIMEDIC_TEST_INPROCESS_TURN_TIMEOUT_FACTOR: { NODE_ENV: "test", CIMEDIC_TEST_INPROCESS_TURN_TIMEOUT_FACTOR: "1000" },
    // v6.1 (#23, #24): keys added to the table.
    CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: { CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "false" },
    CIMEDIC_TEST_PROGRESS_INTERVAL_S: { NODE_ENV: "test", CIMEDIC_TEST_PROGRESS_INTERVAL_S: "5" },
  };
  const failures: string[] = [];
  for (const [key, extra] of Object.entries(valid)) {
    const r = await loadConfig({ ...env, ...extra }, key === "CIMEDIC_CONFIG" ? "max_workers: 3\n" : null);
    if (!r.ok) failures.push(`${key}: ${r.message}`);
  }
  expect(failures).toEqual([]);
});

// v5 (#18): every non-secret key with a type or range constraint in the C1-CFG-01 table, one wrong-type
// value and (where a range exists) one out-of-range value, one key changed per call.
const INVALID_EACH: Record<string, { type?: string; range?: string[]; nodeEnvTest?: boolean }> = {
  CIMEDIC_STORE: { type: "mysql" },
  CIMEDIC_LLM_PROVIDER: { type: "gemini" },
  CIMEDIC_LLM_MODEL: { range: ["m".repeat(101)] },
  CIMEDIC_WORKER_KIND: { type: "gpt" },
  CIMEDIC_WORKER_MODEL: { range: ["w".repeat(101)] },
  CIMEDIC_WORKER_MAX_BUDGET_USD: { type: "abc", range: ["0.09", "20.01"] },
  CIMEDIC_WORKER_IMAGE: { type: "registry.example.invalid/worker:latest" },
  CIMEDIC_EGRESS_PROXY_URL: { type: "ftp://egress-proxy:3128" },
  CIMEDIC_API_PORT: { type: "abc", range: ["1023", "65536"] },
  CIMEDIC_API_URL: { type: "ftp://127.0.0.1:8787" },
  CIMEDIC_ALLOW_NON_LOOPBACK: { type: "1" },
  CIMEDIC_MAX_WORKERS: { type: "two", range: ["0", "17"] },
  CIMEDIC_MAX_ACTIVE_GOALS: { type: "five", range: ["0", "101"] },
  CIMEDIC_SCHEDULER_CONCURRENCY: { type: "four", range: ["0", "17"] },
  CIMEDIC_LOG_LEVEL: { type: "verbose" },
  CIMEDIC_HOST_ID: { type: "Host_A" },
  OTEL_EXPORTER_OTLP_ENDPOINT: { type: "ftp://127.0.0.1:4318" },
  CIMEDIC_FLAG_WORKFLOW_LARGE: { type: "yes" },
  CIMEDIC_TEST_TIME_SCALE: { type: "abc", range: ["0", "1.5"], nodeEnvTest: true },
  CIMEDIC_TEST_INPROCESS_TURN_TIMEOUT_FACTOR: { type: "abc", range: ["0", "1001"], nodeEnvTest: true },
  // v6.1 (#23, #24)
  CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: { type: "yes" },
  CIMEDIC_TEST_PROGRESS_INTERVAL_S: { type: "abc", range: ["0", "31"], nodeEnvTest: true },
};

it(`Scenario: ${CFG01A} [invalid-each]`, async () => {
  const { env } = baseEnv("cfg01a-invalid");
  const accepted: string[] = [];
  const unnamed: string[] = [];
  for (const [key, spec] of Object.entries(INVALID_EACH)) {
    for (const value of [...(spec.type === undefined ? [] : [spec.type]), ...(spec.range ?? [])]) {
      const r = await loadConfig({ ...env, ...(spec.nodeEnvTest ? { NODE_ENV: "test" } : {}), [key]: value });
      if (r.ok) accepted.push(`${key}=${JSON.stringify(value.slice(0, 20))}`);
      else if (!r.message.includes(key)) unnamed.push(`${key}: ${r.message.slice(0, 200)}`);
    }
  }
  // v6 (#8): every secret key with a value one byte below its lower bound; the error names the key, never the value.
  const SECRET_MIN: Record<string, number> = {
    DATABASE_URL: 8, MIGRATION_DATABASE_URL: 8, ANTHROPIC_API_KEY: 20, OPENAI_API_KEY: 20, DEEPSEEK_API_KEY: 20,
    CIMEDIC_TOKEN_VIEWER: 32, CIMEDIC_TOKEN_OPERATOR: 32, CIMEDIC_TOKEN_ADMIN: 32,
  };
  const echoed: string[] = [];
  for (const [key, min] of Object.entries(SECRET_MIN)) {
    const value = synth.filler(`short-${key}`, min - 1, "ABCDEFGHJKMNPQRSTVWXYZabcdefghjkmnpqrstvwxyz23456789");
    const r = await loadConfig({ ...env, [key]: value });
    // The table's own error texts use the lower-case form for tokens (`token_operator too short`, C1-CFG-01b).
    const names = [key, key.replace(/^CIMEDIC_/, "").toLowerCase()];
    if (r.ok) accepted.push(`${key} (${min - 1} bytes)`);
    else {
      if (!names.some((n) => r.message.includes(n))) unnamed.push(`${key}: ${r.message.slice(0, 200)}`);
      if (r.message.includes(value)) echoed.push(key);
    }
  }
  expect({ accepted, unnamed, echoed }).toEqual({ accepted: [], unnamed: [], echoed: [] });
});

// ---------- C1-CFG-01b ----------
const CFG01B = "C1-CFG-01b start-up refuses bad configuration with exit code 78";

interface Refusal {
  row: string;
  runs: Array<{ env: (dir: string, base: Record<string, string>) => Record<string, string>; stderr: string }>;
}

const t = someTokens("cfg01b");
const REFUSALS: Refusal[] = [
  { row: "unknown", runs: [{ env: (_d, b) => ({ ...b, CIMEDIC_MAX_WORKER: "3" }), stderr: "unknown key CIMEDIC_MAX_WORKER" }] },
  { row: "file-missing", runs: [{ env: (d, b) => ({ ...b, CIMEDIC_CONFIG: join(d, "missing", "config.yaml") }), stderr: "config file unreadable" }] },
  {
    row: "file-yaml",
    runs: [{ env: (d, b) => (writeFileSync(join(d, "bad.yaml"), "max_workers: [\n"), { ...b, CIMEDIC_CONFIG: join(d, "bad.yaml") }), stderr: "config file invalid yaml" }],
  },
  {
    row: "secret-in-file",
    runs: [{ env: (d, b) => (writeFileSync(join(d, "secret.yaml"), "token_admin: x\n"), { ...b, CIMEDIC_CONFIG: join(d, "secret.yaml") }), stderr: "secrets must come from environment: token_admin" }],
  },
  {
    row: "provider-key",
    runs: [{ env: (_d, b) => ({ ...b, CIMEDIC_LLM_PROVIDER: "anthropic", CIMEDIC_LLM_MODEL: "model-for-tests" }), stderr: "ANTHROPIC_API_KEY required for provider anthropic" }],
  },
  {
    row: "worker-key",
    runs: [
      {
        env: (_d, b) => ({
          ...b, CIMEDIC_LLM_PROVIDER: "openai", CIMEDIC_LLM_MODEL: "model-for-tests", OPENAI_API_KEY: synth.openaiKey("wk"),
          CIMEDIC_FLAG_WORKER_REAL: "true", CIMEDIC_FLAG_SANDBOX_CONTAINER: "true", CIMEDIC_WORKER_MODEL: "worker-model",
          CIMEDIC_WORKER_IMAGE: `registry.example.invalid/worker@sha256:${"a".repeat(64)}`,
        }),
        // v5 (#19, D0 Q-07): before c6b the flag check fails first; the worker key condition is c6b's to test.
        stderr: "worker.real requires c6b",
      },
    ],
  },
  { row: "codex", runs: [{ env: (_d, b) => ({ ...b, CIMEDIC_WORKER_KIND: "codex" }), stderr: "worker codex not implemented" }] },
  { row: "sqlite", runs: [{ env: (_d, b) => ({ ...b, CIMEDIC_STORE: "sqlite" }), stderr: "store sqlite not available" }] },
  { row: "token-dup", runs: [{ env: (_d, b) => ({ ...b, CIMEDIC_TOKEN_ADMIN: b.CIMEDIC_TOKEN_VIEWER as string }), stderr: "tokens must be distinct" }] },
  { row: "token-short", runs: [{ env: (_d, b) => ({ ...b, CIMEDIC_TOKEN_OPERATOR: "o".repeat(30) + "1" }), stderr: "token_operator too short" }] },
  {
    row: "key-short",
    runs: [{ env: (_d, b) => ({ ...b, CIMEDIC_LLM_PROVIDER: "anthropic", CIMEDIC_LLM_MODEL: "model-for-tests", ANTHROPIC_API_KEY: "k".repeat(11) + "2" }), stderr: "ANTHROPIC_API_KEY too short for redaction" }],
  },
  { row: "secret-long", runs: [{ env: (_d, b) => ({ ...b, CIMEDIC_TOKEN_ADMIN: "L".repeat(2000) }), stderr: "secret too long for redaction: CIMEDIC_TOKEN_ADMIN" }] },
  { row: "bind", runs: [{ env: (_d, b) => ({ ...b, CIMEDIC_API_BIND: "0.0.0.0" }), stderr: "non-loopback bind requires CIMEDIC_ALLOW_NON_LOOPBACK=true" }] },
  { row: "metrics-bind", runs: [{ env: (_d, b) => ({ ...b, CIMEDIC_METRICS_BIND: "0.0.0.0:9464" }), stderr: "metrics bind must be loopback" }] },
  // v6.1 (#23): the local-ci escape hatch is CLI-only; the host refuses it.
  { row: "local-ci-key", runs: [{ env: (_d, b) => ({ ...b, CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true" }), stderr: "CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED is cli-only" }] },
  {
    row: "test-key",
    runs: [
      { env: (_d, b) => ({ ...b, NODE_ENV: "production", CIMEDIC_TEST_FAULT: "sched.before_tx_commit" }), stderr: "test-only key CIMEDIC_TEST_FAULT" },
      { env: (_d, b) => ({ ...b, NODE_ENV: "production", CIMEDIC_TEST_PAUSE_DIR: "/tmp/x" }), stderr: "test-only key CIMEDIC_TEST_PAUSE_DIR" },
      { env: (_d, b) => ({ ...b, NODE_ENV: "production", CIMEDIC_TEST_TIME_SCALE: "0.1" }), stderr: "test-only key CIMEDIC_TEST_TIME_SCALE" },
    ],
  },
];

for (const refusal of REFUSALS) {
  it(`Scenario: ${CFG01B} [${refusal.row}]`, () => {
    for (const spec of refusal.runs) {
      const dir = tmp(`cfg01b-${refusal.row}`);
      const base: Record<string, string> = { ...aHostEnv(writeScript(dir), t), CIMEDIC_DATA_DIR: join(dir, "data") };
      const env = spec.env(dir, base);
      const r = startHost(env, join(dir, "home"));
      expect(r.code, r.stderr.slice(0, 2000)).toBe(78);
      expect(r.stderr).toContain(spec.stderr);
      const secrets = [t.viewer, t.operator, t.admin, t.dbPassword, env.ANTHROPIC_API_KEY, env.OPENAI_API_KEY].filter((v): v is string => !!v && v.length >= 8);
      for (const s of secrets) expect(r.stderr, "no secret value").not.toContain(s);
      expect(r.stderr, "no real path").not.toContain(dir);
      expect(r.stderr, "no real path").not.toContain(REPO_ROOT);
      expect(hasStack(r.stderr), "no stack").toBe(false);
    }
  }, 120_000);
}

// ---------- C1-CFG-01c ----------
const CFG01C = "C1-CFG-01c scripted provider needs no model key";

it(`Scenario: ${CFG01C}`, async () => {
  const { dir, env } = baseEnv("cfg01c");
  for (const k of Object.keys(env)) if (k.endsWith("_API_KEY") || k === "CIMEDIC_LLM_MODEL") delete env[k];
  const r = await startHostUntilConfigLine({ ...env, CIMEDIC_DATA_DIR: join(dir, "data") }, join(dir, "home"));
  expect(r.code).not.toBe(78);
  expect(jsonLines(r.stdout).filter((l) => l.msg === "config")).toHaveLength(1);
  // v6.1 (#22): CIMEDIC_SCRIPT_PATH is optional for the scripted provider.
  const { CIMEDIC_SCRIPT_PATH: _unset, ...withoutScript } = env;
  const r2 = await startHostUntilConfigLine({ ...withoutScript, CIMEDIC_DATA_DIR: join(dir, "data2") }, join(dir, "home"));
  expect(r2.code, r2.stderr.slice(0, 1000)).not.toBe(78);
  expect(jsonLines(r2.stdout).filter((l) => l.msg === "config")).toHaveLength(1);
}, 120_000);

// ---------- C1-CFG-02a ----------
const CFG02A = "C1-CFG-02a secrets never appear in start-up output";
const LOG_FIELDS = ["ts", "level", "msg", "goal_id", "task_id", "trace_id", "request_id", "detail"];

it(`Scenario: ${CFG02A}`, async () => {
  const tokens = someTokens("cfg02");
  const dir = tmp("cfg02a");
  const anthropic = synth.anthropicKey("cfg02");
  const env: Record<string, string> = { ...aHostEnv(writeScript(dir), tokens), ANTHROPIC_API_KEY: anthropic, CIMEDIC_DATA_DIR: join(dir, "data") };
  const r = await startHostUntilConfigLine(env, join(dir, "home"));
  const configLines = jsonLines(r.stdout).filter((l) => l.msg === "config");
  expect(configLines).toHaveLength(1);
  const line = configLines[0] as Record<string, unknown>;
  expect(Object.keys(line).sort()).toEqual([...LOG_FIELDS].sort());
  const config = (line.detail as { config?: Record<string, unknown> } | null)?.config ?? {};
  const field = (key: string) => config[key.replace(/^CIMEDIC_/, "").toLowerCase()] ?? config[key];
  for (const key of SECRET_KEYS) {
    expect(field(key), key).toBe(env[key] ? "***" : "(unset)");
  }
  const output = r.stdout + r.stderr;
  for (const secret of [tokens.viewer, tokens.operator, tokens.admin, tokens.dbPassword, anthropic]) {
    expect(output.split(secret).length - 1, "occurrences of a synthetic secret").toBe(0);
  }
}, 60_000);

// ---------- C1-SEC-01a ----------
const SEC01A = "C1-SEC-01a non-secret environment is not exposed";

it(`Scenario: ${SEC01A}`, async () => {
  const createSecretProvider = await infra("createSecretProvider");
  const token = someTokens("sec").admin;
  const provider = createSecretProvider({ HOME: "/x", PATH: "/usr/bin:/bin", CIMEDIC_TOKEN_ADMIN: token });
  expect(provider.get("HOME")).toBeUndefined();
  expect(provider.get("PATH")).toBeUndefined();
  expect(provider.get("CIMEDIC_TOKEN_ADMIN")).toBe(token);
  const values: unknown[] = provider.allValues();
  expect(values).toEqual([token]);
  expect(values).not.toContain("/x");
});
