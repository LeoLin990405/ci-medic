// R6-07: config and script reads fail closed on a symlink, a fifo, or a huge file.
import { spawnSync } from "node:child_process";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { aHostEnv, aScript, someTokens } from "../../helpers/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";
import { run } from "../../helpers/proc.js";
import { REPO_ROOT } from "../../helpers/repo.js";

const ENTRY = "src/infra/index.ts";

interface LoadErr {
  ok: false;
  errors: string[];
}
type Load = (env: Record<string, string>, fileText?: string | null) => LoadErr | { ok: true };

function envWith(script: string): Record<string, string> {
  return aHostEnv(script, someTokens("r6fd"));
}

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "c1-r6-fd-"));
}

it("rejects a symlinked config file and a symlinked script", async () => {
  const loadConfig = await importOrFail<Load>(ENTRY, "loadConfig");
  const dir = scratch();
  const realConfig = join(dir, "real.yaml");
  const linkConfig = join(dir, "link.yaml");
  writeFileSync(realConfig, "max_workers: 3\n");
  symlinkSync(realConfig, linkConfig);
  const script = join(dir, "script.json");
  writeFileSync(script, `${JSON.stringify(aScript())}\n`);
  const linkedScript = join(dir, "script-link.json");
  symlinkSync(script, linkedScript);
  const config = loadConfig({ ...envWith(script), CIMEDIC_CONFIG: linkConfig });
  expect(config.ok).toBe(false);
  if (!config.ok) expect(config.errors.join(" ")).toContain("unreadable");
  const scripted = loadConfig(envWith(linkedScript));
  expect(scripted.ok).toBe(false);
  if (!scripted.ok) expect(scripted.errors.join(" ")).toContain("CIMEDIC_SCRIPT_PATH invalid");
});

function probeLoad(env: Record<string, string>): { ok: boolean; errors: string[]; timedOut: boolean; code: number | null } {
  const dir = scratch();
  const probe = join(dir, "probe.mjs");
  writeFileSync(
    probe,
    [
      "import { register } from \"node:module\";",
      "import { pathToFileURL } from \"node:url\";",
      "const root = process.cwd();",
      "await register(\"./register-ts.mjs\", pathToFileURL(`${root}/src/main.ts`).href);",
      "const infra = await import(pathToFileURL(`${root}/src/infra/index.ts`).href);",
      "const loaded = infra.loadConfig(process.env);",
      "process.stdout.write(JSON.stringify({ ok: loaded.ok, errors: loaded.errors ?? [] }));",
      "",
    ].join("\n"),
  );
  const result = run(process.execPath, [probe], { cwd: REPO_ROOT, env, timeoutMs: 1_500 });
  let parsed: { ok?: boolean; errors?: string[] } = {};
  try {
    parsed = JSON.parse(result.stdout) as { ok?: boolean; errors?: string[] };
  } catch {
    parsed = {};
  }
  return {
    ok: parsed.ok === true,
    errors: parsed.errors ?? [],
    timedOut: result.timedOut,
    code: result.code,
  };
}

it("rejects a fifo config and a fifo script without waiting for a writer", () => {
  const dir = scratch();
  const script = join(dir, "script.json");
  writeFileSync(script, `${JSON.stringify(aScript())}\n`);
  const configFifo = join(dir, "config.fifo");
  const scriptFifo = join(dir, "script.fifo");
  expect(spawnSync("/usr/bin/mkfifo", [configFifo]).status).toBe(0);
  expect(spawnSync("/usr/bin/mkfifo", [scriptFifo]).status).toBe(0);
  const config = probeLoad({ ...envWith(script), CIMEDIC_CONFIG: configFifo, PATH: process.env.PATH ?? "/usr/bin:/bin" });
  expect(config.timedOut).toBe(false);
  expect(config.code).toBe(0);
  expect(config.ok).toBe(false);
  expect(config.errors.join(" ")).toContain("unreadable");
  const scripted = probeLoad({ ...envWith(scriptFifo), PATH: process.env.PATH ?? "/usr/bin:/bin" });
  expect(scripted.timedOut).toBe(false);
  expect(scripted.code).toBe(0);
  expect(scripted.ok).toBe(false);
  expect(scripted.errors.join(" ")).toContain("CIMEDIC_SCRIPT_PATH invalid");
});

it("rejects a config file larger than one mebibyte", async () => {
  const loadConfig = await importOrFail<Load>(ENTRY, "loadConfig");
  const dir = scratch();
  const script = join(dir, "script.json");
  writeFileSync(script, `${JSON.stringify(aScript())}\n`);
  const huge = join(dir, "huge.yaml");
  writeFileSync(huge, `max_workers: 3\n${"# comment\n".repeat(120_000)}`);
  const loaded = loadConfig({ ...envWith(script), CIMEDIC_CONFIG: huge });
  expect(loaded.ok).toBe(false);
  if (!loaded.ok) expect(loaded.errors.join(" ")).toContain("unreadable");
});
