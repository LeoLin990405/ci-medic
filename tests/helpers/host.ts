// Starting the host composition root and the CLI through npm scripts, and loading configuration
// in-process. D0 Q-10 (v5): the composition roots are not run as `.ts` directly (imports use `.js`
// suffixes), so the tests go through the project's npm scripts: `npm start` for the host
// (`src/main.ts`) and `npm run cimedic -- …` for the CLI (`src/cli-main.ts`).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT, repoPath, requireFile } from "./repo.js";
import { run, runAsync, type RunResult } from "./proc.js";
import { ENTRY, infra } from "./sut.js";
import { aScript } from "./builders.js";

/** Writes a valid scripted-provider script (C1-CON-16) into `dir` and returns its path. */
export function writeScript(dir: string): string {
  const path = join(dir, "script.json");
  writeFileSync(path, JSON.stringify(aScript(), null, 2));
  return path;
}

/** Fails the case as `missing module …` until the composition root and its npm script exist. */
export function requireScript(entry: string, script: string): void {
  requireFile(entry);
  const pkg = JSON.parse(readFileSync(repoPath("package.json"), "utf8")) as { scripts?: Record<string, string> };
  if (!pkg.scripts?.[script]) throw new Error(`missing module package.json scripts.${script}`);
}

/** npm needs a HOME for its cache; it gets a scratch one so nothing is written to the real home. */
const npmEnv = (env: Record<string, string>, home: string) => ({ HOME: home, npm_config_update_notifier: "false", ...env });

/** Starts the host (`npm --silent start`) with exactly `env` and waits for it to exit. */
export function startHost(env: Record<string, string>, home: string, timeoutMs = 60_000): RunResult {
  requireScript(ENTRY.hostMain, "start");
  return run("npm", ["--silent", "start"], { env: npmEnv(env, home), cwd: REPO_ROOT, timeoutMs });
}

/** Starts the host and stops it once the `msg: "config"` start-up line appeared (or after `timeoutMs`). */
export function startHostUntilConfigLine(env: Record<string, string>, home: string, timeoutMs = 60_000): Promise<RunResult> {
  requireScript(ENTRY.hostMain, "start");
  return runAsync("npm", ["--silent", "start"], {
    env: npmEnv(env, home),
    cwd: REPO_ROOT,
    timeoutMs,
    graceMs: 1000,
    until: (stdout) => /"msg"\s*:\s*"config"/.test(stdout),
  });
}

/** Runs the CLI: `npm --silent run cimedic -- <args>`. */
export function runCli(args: string[], env: Record<string, string>, home: string, timeoutMs = 120_000): RunResult {
  requireScript(ENTRY.cliMain, "cimedic");
  return run("npm", ["--silent", "run", "cimedic", "--", ...args], { env: npmEnv(env, home), cwd: REPO_ROOT, timeoutMs });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Settled = { ok: true; config: any } | { ok: false; message: string };

/** `loadConfig(env, fileText)`, normalised: a thrown error or `{ok:false, errors}` becomes `{ok:false, message}`. */
export async function loadConfig(env: Record<string, string>, fileText: string | null = null): Promise<Settled> {
  const fn = await infra("loadConfig");
  try {
    const r = await fn(env, fileText);
    if (r && typeof r === "object" && "ok" in r) {
      return r.ok ? { ok: true, config: r.config ?? r.value } : { ok: false, message: JSON.stringify(r.errors ?? r) };
    }
    return { ok: true, config: r };
  } catch (e) {
    return { ok: false, message: String((e as Error)?.message ?? e) };
  }
}

/** True when `text` contains a stack-trace frame. */
export const hasStack = (text: string) => /\n\s+at\s+\S+/.test(text) || /\.(ts|js|mjs):\d+:\d+/.test(text);
