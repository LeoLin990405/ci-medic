// The CLI stable entry (`npm run cli -- <command>`, composition root `src/cli-main.ts`), the
// lock generator (`npm run fixtures:lock`) and the in-process CLI runner used where a case must
// inject a fake API client, a fake command runner or an in-memory hook (C7-CLI-01b, C7-CLI-02a,
// C7-INT-02a [argv]).
import { run, type RunResult } from "../proc.js";
import { REPO_ROOT } from "../repo.js";
import { importOrFail } from "../importOrFail.js";
import { C7_ENTRY, npmScript, testing } from "./entries.js";
import { spawnGroup, type Child } from "./procs.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export interface CliRun {
  cwd?: string;
  timeoutMs?: number;
}

const npmEnv = (env: Record<string, string>): Record<string, string> => ({ npm_config_update_notifier: "false", ...env });

/** `npm run cli -- <args>`. */
export function runCli(args: readonly string[], env: Record<string, string>, opts: CliRun = {}): RunResult {
  npmScript("cli", [C7_ENTRY.cliMain]);
  return run("npm", ["--silent", "run", "cli", "--", ...args], {
    cwd: opts.cwd ?? REPO_ROOT,
    env: npmEnv(env),
    timeoutMs: opts.timeoutMs ?? 120_000,
  });
}

/** `npm run cli -- <args>` as a process group, for cases that stop the CLI while it runs. */
export function spawnCli(args: readonly string[], env: Record<string, string>, opts: CliRun = {}): Child {
  npmScript("cli", [C7_ENTRY.cliMain]);
  return spawnGroup("npm", ["--silent", "run", "cli", "--", ...args], { cwd: opts.cwd ?? REPO_ROOT, env: npmEnv(env) });
}

/** `npm run fixtures:lock -- <args>` (C7-FIX-01). */
export function runFixturesLock(args: readonly string[], env: Record<string, string>, opts: CliRun = {}): RunResult {
  npmScript("fixtures:lock", [C7_ENTRY.intake, C7_ENTRY.fixturesLock]);
  return run("npm", ["--silent", "run", "fixtures:lock", "--", ...args], {
    cwd: opts.cwd ?? REPO_ROOT,
    env: npmEnv(env),
    timeoutMs: opts.timeoutMs ?? 300_000,
  });
}

export interface InProcessCli {
  argv: string[];
  env: Record<string, string>;
  cwd?: string;
  stdin?: string;
  /** Injected ports: e.g. `ApiClientFactory.create("fake", …)`, `CommandRunnerFactory.create("fake", …)`. */
  deps?: { apiClient?: unknown; commandRunner?: unknown };
  hooks?: Record<string, Any>;
}

export interface InProcessCliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** The CLI's main function in this process, with injected dependencies (same code path as `npm run cli`). */
export async function runCliInProcess(input: InProcessCli): Promise<InProcessCliResult> {
  const runMain = (await testing("control", "runCli")) as (input: InProcessCli) => Promise<InProcessCliResult>;
  return runMain(input);
}

/** The C7 factories from the Control context's public entry (design §5.6). */
export const apiClientFactory = (): Promise<Any> => importOrFail(C7_ENTRY.control, "ApiClientFactory");

/** `CommandRunnerFactory` (kinds `host`, `fake`; `sandbox` is registered by c6b). */
export const commandRunnerFactory = (): Promise<Any> => importOrFail(C7_ENTRY.control, "CommandRunnerFactory");
