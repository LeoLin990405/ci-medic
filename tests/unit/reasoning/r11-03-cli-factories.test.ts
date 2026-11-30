import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { c1PortFactories } from "../../../src/infra/index.js";
import { AgentRuntimeFactory, LLMProviderFactory } from "../../../src/reasoning/index.js";

const REPO_ROOT = resolve(process.cwd());
const CLI_MAIN = join(REPO_ROOT, "src", "cli-main.ts");

function runCliFactories(env: Record<string, string>): {
  code: number | null;
  signal: NodeJS.Signals | null;
  error: Error | undefined;
  stdout: string;
  stderr: string;
} {
  const res = spawnSync(process.execPath, ["--experimental-strip-types", CLI_MAIN, "factories"], {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
    timeout: 15_000,
  });
  return {
    code: res.status,
    signal: res.signal,
    error: res.error,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

describe("R24-03 (A2 #5 / Q-C5-D-HOLD-06): cimedic factories preserves held 5-port C1 baseline while C5 public API exports both factories", () => {
  it("supports flat C1 5-port output under npm run cimedic -- factories and lists all Stage-3 host/CLI factories (including AgentRuntimeFactory & LLMProviderFactory) by default", () => {
    const expectedC1Lines = Object.entries(c1PortFactories)
      .flatMap(([port, f]) => f.kinds().map((kind) => `${port} ${kind}`))
      .sort();

    // 1. C1 `npm run cimedic -- factories` compatibility mode (npm_lifecycle_event=cimedic)
    const c1Res = runCliFactories({
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      npm_lifecycle_event: "cimedic",
    });
    expect(c1Res.error).toBeUndefined();
    expect(c1Res.signal).toBeNull();
    expect(c1Res.code, c1Res.stderr).toBe(0);

    const c1Lines = c1Res.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    for (const line of c1Lines) {
      expect(line).toMatch(/^\S+ \S+$/);
    }
    expect(new Set(c1Lines).size).toBe(c1Lines.length);
    expect([...c1Lines].sort()).toEqual(expectedC1Lines);

    // 2. Default Stage-3 `factories` output lists both composition roots including C5 factories
    const emptyRes = runCliFactories({ PATH: process.env["PATH"] ?? "/usr/bin:/bin" });
    expect(emptyRes.error).toBeUndefined();
    expect(emptyRes.signal).toBeNull();
    expect(emptyRes.code, emptyRes.stderr).toBe(0);
    expect(emptyRes.stdout).toContain("[src/main.ts]");
    expect(emptyRes.stdout).toContain("[src/cli-main.ts]");
    expect(emptyRes.stdout).toContain("AgentRuntimeFactory:");
    expect(emptyRes.stdout).toContain("LLMProviderFactory:");

    // C5 public API still exports both factories and all expected kinds.
    expect([...AgentRuntimeFactory.kinds()].sort()).toEqual(["fake", "pi", "scripted"]);
    expect([...LLMProviderFactory.kinds()].sort()).toEqual(["anthropic", "deepseek", "fake", "openai", "scripted"]);

    // 3. Invalid config + secret values in environment -> still exits 0 and emits 0 secrets/URLs
    const fakeKey = "sk-r11-factories-must-not-leak-1234567890";
    const fakeAdmin = "r11_admin_token_must_not_leak_999988887777";
    const noisyRes = runCliFactories({
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      DATABASE_URL: "postgres://user:secretpass@127.0.0.1:5432/bad",
      CIMEDIC_MAX_WORKERS: "not-an-integer",
      OPENAI_API_KEY: fakeKey,
      CIMEDIC_TOKEN_ADMIN: fakeAdmin,
      CIMEDIC_SCRIPT_PATH: "/nonexistent/path/that/must/not/be/opened.json",
    });
    expect(noisyRes.error).toBeUndefined();
    expect(noisyRes.signal).toBeNull();
    expect(noisyRes.code, noisyRes.stderr).toBe(0);
    expect(noisyRes.stdout).toBe(emptyRes.stdout);
    const combined = `${noisyRes.stdout}${noisyRes.stderr}`;
    expect(combined).not.toContain(fakeKey);
    expect(combined).not.toContain(fakeAdmin);
    expect(combined).not.toContain("postgres://");
    expect(combined).not.toContain("not-an-integer");
  }, 30_000);
});
