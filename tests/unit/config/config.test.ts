// D6: configuration layers, secret provider, and the v5 flag check order.
// Red on the pre-implementation tree: loadConfig / createSecretProvider / createFlags are missing.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { aScript, someTokens } from "../../helpers/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";

const ENTRY = "src/infra/index.ts";

interface LoadOk {
  ok: true;
  config: { max_workers: number; flags: Record<string, boolean> };
}
interface LoadErr {
  ok: false;
  errors: string[];
}
type Load = (env: Record<string, string>, fileText?: string | null) => Promise<LoadOk | LoadErr>;
interface SecretProvider {
  get(name: string): string | undefined;
  allValues(): string[];
}
interface Flags {
  isEnabled(name: string): boolean;
  flagsSnapshot(): Record<string, boolean>;
}
interface FlagOpts {
  provider?: unknown;
  logger?: { records: Array<{ level: string; msg: string; detail?: { flag?: string } }>; warn(obj: unknown, msg?: string): void };
}

function baseEnv(): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "c1-cfg-"));
  const script = join(dir, "script.json");
  writeFileSync(script, JSON.stringify(aScript()));
  const tokens = someTokens("unit");
  return {
    PATH: "/usr/bin:/bin",
    HOME: "/tmp/home",
    DATABASE_URL: `postgres://app:${tokens.dbPassword}@127.0.0.1:1/cimedic`,
    CIMEDIC_LLM_PROVIDER: "scripted",
    CIMEDIC_SCRIPT_PATH: script,
    CIMEDIC_TOKEN_VIEWER: tokens.viewer,
    CIMEDIC_TOKEN_OPERATOR: tokens.operator,
    CIMEDIC_TOKEN_ADMIN: tokens.admin,
  };
}

async function load(): Promise<Load> {
  return importOrFail(ENTRY, "loadConfig");
}

it("merges defaults, then config text, then environment", async () => {
  const loadConfig = await load();
  const env = baseEnv();
  const file = "max_workers: 3\n";
  const both = await loadConfig({ ...env, CIMEDIC_MAX_WORKERS: "4" }, file);
  expect(both.ok && both.config.max_workers).toBe(4);
  const fileOnly = await loadConfig(env, file);
  expect(fileOnly.ok && fileOnly.config.max_workers).toBe(3);
  const defaults = await loadConfig(env, null);
  expect(defaults.ok && defaults.config.max_workers).toBe(2);
});

it("treats an empty secret as unset and hides non-secrets", async () => {
  const loadConfig = await load();
  const createSecretProvider = await importOrFail<(env: Record<string, string>) => SecretProvider>(ENTRY, "createSecretProvider");
  const env = { ...baseEnv(), ANTHROPIC_API_KEY: "" };
  const loaded = await loadConfig(env, null);
  expect(loaded.ok).toBe(true);
  const provider = createSecretProvider(env);
  expect(provider.get("ANTHROPIC_API_KEY")).toBeUndefined();
  expect(provider.get("HOME")).toBeUndefined();
  expect(provider.get("PATH")).toBeUndefined();
  expect(provider.get("CIMEDIC_TOKEN_ADMIN")).toBe(env.CIMEDIC_TOKEN_ADMIN);
  expect(provider.allValues()).not.toContain("/tmp/home");
  expect(provider.allValues()).toContain(env.CIMEDIC_TOKEN_ADMIN);
});

it("rejects an unknown key and a bad integer without echoing the value", async () => {
  const loadConfig = await load();
  const unknown = await loadConfig({ ...baseEnv(), CIMEDIC_MAX_WORKER: "3" }, null);
  expect(unknown.ok).toBe(false);
  if (!unknown.ok) expect(unknown.errors.join(" ")).toContain("unknown key CIMEDIC_MAX_WORKER");
  const bad = await loadConfig({ ...baseEnv(), CIMEDIC_MAX_WORKERS: "2.5" }, null);
  expect(bad.ok).toBe(false);
  if (!bad.ok) {
    const message = bad.errors.join(" ");
    expect(message).toContain("CIMEDIC_MAX_WORKERS");
    expect(message).not.toContain("2.5");
  }
});

it("lets an environment flag beat the file and rejects an unknown flag", async () => {
  const loadConfig = await load();
  const yaml = "flags:\n  workflow.large: true\n";
  const withEnv = await loadConfig({ ...baseEnv(), CIMEDIC_FLAG_WORKFLOW_LARGE: "false" }, yaml);
  expect(withEnv.ok && withEnv.config.flags["workflow.large"]).toBe(false);
  const fileOnly = await loadConfig(baseEnv(), yaml);
  expect(fileOnly.ok && fileOnly.config.flags["workflow.large"]).toBe(true);
  const huge = await loadConfig({ ...baseEnv(), CIMEDIC_FLAG_WORKFLOW_HUGE: "true" }, null);
  expect(huge.ok).toBe(false);
  if (!huge.ok) expect(huge.errors.join(" ")).toContain("unknown flag workflow.huge");
});

it("checks c-level, container, then undelivered c6b, and stops at the first failure", async () => {
  const loadConfig = await load();
  const createFlags = await importOrFail<(config: LoadOk["config"], opts?: FlagOpts) => Promise<Flags>>(ENTRY, "createFlags");
  const clevel = await loadConfig({ ...baseEnv(), CIMEDIC_FLAG_REVIEW_LLM: "true" }, null);
  expect(clevel.ok).toBe(true);
  if (!clevel.ok) return;
  await expect(createFlags(clevel.config)).rejects.toThrow(/flag review\.llm not implemented/);

  const real = await loadConfig({ ...baseEnv(), CIMEDIC_FLAG_WORKER_REAL: "true" }, null);
  expect(real.ok).toBe(true);
  if (!real.ok) return;
  await expect(createFlags(real.config)).rejects.toThrow(/worker\.real requires sandbox\.container/);

  const both = await loadConfig(
    { ...baseEnv(), CIMEDIC_FLAG_WORKER_REAL: "true", CIMEDIC_FLAG_SANDBOX_CONTAINER: "true" },
    null,
  );
  expect(both.ok).toBe(true);
  if (!both.ok) return;
  await expect(createFlags(both.config)).rejects.toThrow(/worker\.real requires c6b/);
  await expect(createFlags(both.config)).rejects.not.toThrow(/ANTHROPIC_API_KEY required for worker/);
});

it("fails closed on a security-flag evaluation error and warns for other flags", async () => {
  const loadConfig = await load();
  const createFlags = await importOrFail<(config: LoadOk["config"], opts?: FlagOpts) => Promise<Flags>>(ENTRY, "createFlags");
  const loaded = await loadConfig(baseEnv(), null);
  expect(loaded.ok).toBe(true);
  if (!loaded.ok) return;
  const provider = {
    metadata: { name: "fake-provider" },
    runsOn: "server",
    hooks: [],
    initialize: () => Promise.resolve(),
    resolveBooleanEvaluation: async (flagKey: string, defaultValue: boolean) =>
      flagKey === "sandbox.container"
        ? { value: defaultValue, reason: "ERROR", errorCode: "GENERAL", errorMessage: "fake provider failure" }
        : { value: false, reason: "STATIC" },
    resolveStringEvaluation: async (_k: string, d: string) => ({ value: d, reason: "STATIC" }),
    resolveNumberEvaluation: async (_k: string, d: number) => ({ value: d, reason: "STATIC" }),
    resolveObjectEvaluation: async (_k: string, d: unknown) => ({ value: d, reason: "STATIC" }),
  };
  const failed = createFlags(loaded.config, { provider });
  await expect(failed).rejects.toMatchObject({ exitCode: 78 });
  await expect(failed).rejects.toThrow(/flag sandbox\.container evaluation failed/);

  const records: Array<{ level: string; msg: string; detail?: { flag?: string } }> = [];
  const logger = {
    records,
    warn(obj: unknown, msg?: string) {
      const detail = obj && typeof obj === "object" ? (obj as { flag?: string }) : undefined;
      records.push({ level: "warn", msg: msg ?? "", ...(detail ? { detail } : {}) });
    },
  };
  const soft = {
    ...provider,
    resolveBooleanEvaluation: async (flagKey: string, defaultValue: boolean) =>
      flagKey === "telemetry.otlp"
        ? { value: defaultValue, reason: "ERROR", errorCode: "GENERAL" }
        : { value: flagKey === "workflow.large", reason: "STATIC" },
  };
  const flags = await createFlags(loaded.config, { provider: soft, logger });
  expect(flags.isEnabled("telemetry.otlp") instanceof Promise).toBe(false);
  expect(flags.isEnabled("telemetry.otlp")).toBe(false);
  expect(records.filter((row) => row.msg === "flag_eval_failed")).toEqual([
    { level: "warn", msg: "flag_eval_failed", detail: { flag: "telemetry.otlp" } },
  ]);
});
