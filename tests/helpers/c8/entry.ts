// C8 stable external entries. Every accessor throws `missing module <path>` or
// `missing export <name>` while the entry does not exist, so a missing entry becomes a
// failure inside the test case (never a collection error).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT, repoPath, requireFile } from "../repo.js";
import { run, type RunResult } from "../proc.js";
import { aHostEnv } from "../builders.js";
import { writeScript } from "../host.js";

/** A valid host env (scripted provider, three tokens, a scratch data dir) in `dir`. */
export function hostEnv(dir: string, extra: Record<string, string> = {}): Record<string, string> {
  return { ...aHostEnv(writeScript(dir)), CIMEDIC_DATA_DIR: join(dir, "data"), ...extra };
}

export const CLI_ENTRY = "src/cli-main.ts";

/** Fails the case as `missing module src/cli-main.ts` until the CLI composition root exists. */
export function requireCli(): string {
  return requireFile(CLI_ENTRY);
}

/** Fails the case as `missing module package.json scripts.<name>` until the npm script exists. */
export function requireScript(name: string): void {
  requireFile("package.json");
  const pkg = JSON.parse(readFileSync(repoPath("package.json"), "utf8")) as { scripts?: Record<string, string> };
  if (!pkg.scripts?.[name]) throw new Error(`missing module package.json scripts.${name}`);
}

const npmEnv = (env: Record<string, string>, home: string): Record<string, string> =>
  ({ HOME: home, npm_config_update_notifier: "false", ...env });

/** Runs `npm --silent run <script> -- <args>`; requires the script and the CLI root first. */
export function npmScript(script: string, args: string[], env: Record<string, string>, home: string, timeoutMs = 120_000): RunResult {
  requireScript(script);
  requireCli();
  return run("npm", ["--silent", "run", script, "--", ...args], { env: npmEnv(env, home), cwd: REPO_ROOT, timeoutMs });
}

/** `npm --silent run cli -- <args>` (C7 CLI entry, C7-CLI-01). */
export function cli(args: string[], env: Record<string, string>, home: string, timeoutMs = 120_000): RunResult {
  requireScript("cli");
  requireCli();
  return run("npm", ["--silent", "run", "cli", "--", ...args], { env: npmEnv(env, home), cwd: REPO_ROOT, timeoutMs });
}

export function npmScriptIn(cwd: string, script: string, args: string[], env: Record<string, string>, home: string, timeoutMs = 120_000): RunResult {
  requireScript(script);
  requireCli();
  return run("npm", ["--silent", "run", script, "--", ...args], { env: npmEnv(env, home), cwd, timeoutMs });
}

export function hostDist(env: Record<string, string>, home: string, timeoutMs = 30_000): RunResult {
  const entry = requireRepoFile("dist/main.js");
  return run(process.execPath, [entry], { env: { HOME: home, ...env }, cwd: REPO_ROOT, timeoutMs });
}

/** A repository file the C8 change must ship; missing files fail the case inside the test. */
export function requireRepoFile(rel: string): string {
  return requireFile(rel);
}

/** The npm script names C8 adds (proposal §影响哪些契约). */
export const C8_SCRIPTS = [
  "demo", "setup", "quickstart", "onboarding:check", "scenario:coverage", "trap:check",
  "docs:check", "runbook:drill", "release:check", "eval",
] as const;