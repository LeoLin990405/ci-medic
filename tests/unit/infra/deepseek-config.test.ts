import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { aScript, someTokens } from "../../helpers/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";

const ENTRY = "src/infra/index.ts";

function scriptedEnv(): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "c1-deepseek-cfg-"));
  const script = join(dir, "script.json");
  writeFileSync(script, JSON.stringify(aScript()));
  const tokens = someTokens("ds");
  return {
    PATH: "/usr/bin:/bin",
    NODE_ENV: "test",
    DATABASE_URL: `postgres://app:${tokens.dbPassword}@127.0.0.1:5432/cimedic`,
    CIMEDIC_LLM_PROVIDER: "scripted",
    CIMEDIC_SCRIPT_PATH: script,
    CIMEDIC_TOKEN_VIEWER: tokens.viewer,
    CIMEDIC_TOKEN_OPERATOR: tokens.operator,
    CIMEDIC_TOKEN_ADMIN: tokens.admin,
  };
}

it("accepts provider deepseek only when DEEPSEEK_API_KEY is present and long enough", async () => {
  const loadConfig = await importOrFail<
    (env: Record<string, string>) => { ok: boolean; errors?: string[]; config?: { llm_provider: string } }
  >(ENTRY, "loadConfig");
  const refuseHost = await importOrFail<(config: unknown, env: Record<string, string>) => string | null>(
    ENTRY,
    "refuseHost",
  );
  const createSecretProvider = await importOrFail<
    (env: Record<string, string | undefined>) => { get(name: string): string | undefined }
  >(ENTRY, "createSecretProvider");
  const configKeyTable = await importOrFail<() => Array<{ name: string; secret: boolean }>>(ENTRY, "configKeyTable");

  const base = scriptedEnv();
  const missing = loadConfig({
    ...base,
    CIMEDIC_LLM_PROVIDER: "deepseek",
    CIMEDIC_LLM_MODEL: "deepseek-flash",
  });
  expect(missing.ok, JSON.stringify(missing.errors)).toBe(true);
  expect(refuseHost(missing.config, { ...base, CIMEDIC_LLM_PROVIDER: "deepseek", CIMEDIC_LLM_MODEL: "deepseek-flash" })).toBe(
    "DEEPSEEK_API_KEY required for provider deepseek",
  );

  const shortKey = "d".repeat(19);
  const short = loadConfig({
    ...base,
    CIMEDIC_LLM_PROVIDER: "deepseek",
    CIMEDIC_LLM_MODEL: "deepseek-flash",
    DEEPSEEK_API_KEY: shortKey,
  });
  expect(short.ok).toBe(false);
  expect(short.errors?.join(" ")).toContain("DEEPSEEK_API_KEY too short");
  expect(short.errors?.join(" ") ?? "").not.toContain(shortKey);

  const key = `ds-config-secret-${"a".repeat(12)}`;
  const env = {
    ...base,
    CIMEDIC_LLM_PROVIDER: "deepseek",
    CIMEDIC_LLM_MODEL: "deepseek-flash",
    DEEPSEEK_API_KEY: key,
  };
  const loaded = loadConfig(env);
  expect(loaded.ok, JSON.stringify(loaded.errors)).toBe(true);
  expect(loaded.config?.llm_provider).toBe("deepseek");
  expect(refuseHost(loaded.config, env)).toBeNull();
  expect(createSecretProvider(env).get("DEEPSEEK_API_KEY")).toBe(key);
  expect(createSecretProvider({ ...env, DEEPSEEK_API_KEY: "" }).get("DEEPSEEK_API_KEY")).toBeUndefined();
  expect(configKeyTable().some((row) => row.name === "DEEPSEEK_API_KEY" && row.secret === true)).toBe(true);
});
