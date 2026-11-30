// v6.1 configuration keys. Host refusal stays in refuseHost, not the CLI loader.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { aScript, someTokens } from "../../helpers/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";

const ENTRY = "src/infra/index.ts";

function baseEnv(scriptPath?: string): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "c1-v63-cfg-"));
  const script = scriptPath === undefined ? join(dir, "script.json") : scriptPath;
  if (scriptPath === undefined) writeFileSync(script, JSON.stringify(aScript()));
  const tokens = someTokens("v63");
  const env: Record<string, string> = {
    PATH: "/usr/bin:/bin",
    NODE_ENV: "test",
    DATABASE_URL: `postgres://app:${tokens.dbPassword}@127.0.0.1:5432/cimedic`,
    CIMEDIC_LLM_PROVIDER: "scripted",
    CIMEDIC_TOKEN_VIEWER: tokens.viewer,
    CIMEDIC_TOKEN_OPERATOR: tokens.operator,
    CIMEDIC_TOKEN_ADMIN: tokens.admin,
  };
  if (scriptPath !== "") env["CIMEDIC_SCRIPT_PATH"] = script;
  return env;
}

it("allows a scripted provider with no CIMEDIC_SCRIPT_PATH", async () => {
  const loadConfig = await importOrFail<(env: Record<string, string>) => { ok: boolean; errors?: string[] }>(ENTRY, "loadConfig");
  const env = baseEnv("");
  delete env["CIMEDIC_SCRIPT_PATH"];
  const loaded = loadConfig(env);
  expect(loaded.ok, JSON.stringify(loaded.errors)).toBe(true);
});

it("refuses CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED on the host and accepts the progress test key", async () => {
  const loadConfig = await importOrFail<(env: Record<string, string>) => { ok: boolean; errors?: string[]; config?: { test_progress_interval_s?: number } }>(ENTRY, "loadConfig");
  const refuseHost = await importOrFail<(config: unknown, env: Record<string, string>) => string | null>(ENTRY, "refuseHost");
  const env = baseEnv();
  env["CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED"] = "true";
  const loaded = loadConfig(env);
  expect(loaded.ok, JSON.stringify(loaded.errors)).toBe(true);
  expect(refuseHost(loaded.config, env)).toBe("CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED is cli-only");

  const quiet = baseEnv();
  const plain = loadConfig(quiet);
  expect(plain.ok).toBe(true);
  expect(plain.config?.test_progress_interval_s).toBe(30);
  const set = loadConfig({ ...quiet, CIMEDIC_TEST_PROGRESS_INTERVAL_S: "5" });
  expect(set.ok, JSON.stringify(set.errors)).toBe(true);
  expect(set.config?.test_progress_interval_s).toBe(5);
  const low = loadConfig({ ...quiet, CIMEDIC_TEST_PROGRESS_INTERVAL_S: "0" });
  expect(low.ok).toBe(false);
  const production = loadConfig({ ...quiet, NODE_ENV: "production", CIMEDIC_TEST_PROGRESS_INTERVAL_S: "5" });
  expect(production.ok).toBe(false);
  expect(production.errors?.join(" ")).toContain("test-only key CIMEDIC_TEST_PROGRESS_INTERVAL_S");
});

it("exports the key table and the flag table from the infra barrel", async () => {
  const configKeyTable = await importOrFail<() => Array<{ name: string; type: string; secret: boolean }>>(ENTRY, "configKeyTable");
  const flagTable = await importOrFail<() => Array<{ name: string; type: string; def: boolean }>>(ENTRY, "flagTable");
  const keys = configKeyTable();
  expect(keys.some((row) => row.name === "CIMEDIC_SCRIPT_PATH" && row.secret === false)).toBe(true);
  expect(keys.some((row) => row.name === "CIMEDIC_TEST_PROGRESS_INTERVAL_S")).toBe(true);
  expect(keys.some((row) => row.name === "DATABASE_URL" && row.secret === true)).toBe(true);
  const flags = flagTable();
  expect(flags.map((row) => row.name)).toEqual([
    "worker.real",
    "sandbox.container",
    "review.llm",
    "trigger.github",
    "workflow.large",
    "telemetry.otlp",
  ]);
  expect(flags.every((row) => row.type === "boolean" && row.def === false)).toBe(true);
});
