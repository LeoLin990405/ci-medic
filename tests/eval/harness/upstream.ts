// Upstream interface layer for the eval harness.
//
// The harness never assembles an execution path of its own: every capability it needs is
// either a product entry point named by a spec (loaded through a dynamic import so a
// missing module becomes a typed error, never a crash) or the C7 CLI. Anything the C8
// branch does not have yet fails with `UpstreamUnavailable`, which names the owner, so
// the report can list it under 待上游 instead of guessing.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";

export class UpstreamUnavailable extends Error {
  readonly capability: string;
  readonly owner: string;
  readonly detail: string;

  constructor(capability: string, owner: string, detail: string) {
    super(`${capability} unavailable (${owner}): ${detail}`);
    this.name = "UpstreamUnavailable";
    this.capability = capability;
    this.owner = owner;
    this.detail = detail;
  }
}

const MODULES = {
  intake: "src/intake/index.ts",
  execution: "src/execution/index.ts",
  sharedKernel: "src/shared-kernel/index.ts",
} as const;

async function loadModule(path: string): Promise<Record<string, unknown>> {
  if (!existsSync(path)) throw new UpstreamUnavailable(path, "C1/C6/C7", "module not present on this branch");
  return (await import(`../../${path}`)) as Record<string, unknown>;
}

/** `resetFixture(fixture, scenario)` from C7a (amendments-register R16, C8 scenarios.md). */
export async function resetFixture(fixture: string, scenario: string): Promise<string> {
  const mod = await loadModule(MODULES.intake);
  const fn = mod["resetFixture"];
  if (typeof fn !== "function") {
    throw new UpstreamUnavailable("resetFixture", "C7a (R16)", "src/intake/index.ts exports only contextId on this branch");
  }
  const result = (await (fn as (f: string, s: string) => Promise<unknown>)(fixture, scenario)) as { workCopy?: string };
  if (typeof result?.workCopy !== "string") throw new UpstreamUnavailable("resetFixture", "C7a (R16)", "returned no work copy path");
  return result.workCopy;
}

export interface TrustedCommandRequest {
  lockEntry: unknown;
  manifestBytes: Uint8Array;
  scenario: string;
  command_id: string;
  argv_sha256: string;
  role: "base" | "head";
  srcDir: string;
  sandbox: "worktree" | "container";
}

/**
 * C6's single trusted-execution entry (C6-SBX-02, R44, R44a). The object-parameter form
 * is the one C6 ships and the form the frozen eval.md §2 now spells: the entry resolves
 * and verifies argv itself from the trusted manifest (matching `argv_sha256` and the
 * `command_id`), refuses a mismatch as `argv_mismatch` with zero starts, and takes no
 * raw argv. The E0 report's QUESTION-1 (positional-vs-object signature) is closed by the
 * H-18 freeze: eval.md §2 adopted the R44a object form, so the harness calls it verbatim.
 */
export async function runTrustedCommand(request: TrustedCommandRequest): Promise<unknown> {
  const mod = await loadModule(MODULES.execution);
  const fn = mod["runTrustedCommand"];
  if (typeof fn !== "function") {
    throw new UpstreamUnavailable("runTrustedCommand", "C6 (R44a)", "src/execution/index.ts exports only contextId on this branch");
  }
  return (fn as (r: TrustedCommandRequest) => Promise<unknown>)(request);
}

/** The mock Worker launcher argv C6 must export for the expected process set (V4b-2). */
export async function mockWorkerLauncherArgv(): Promise<{ argv: string[]; argv_sha256: string }> {
  const mod = await loadModule(MODULES.execution);
  const fn = mod["mockWorkerLauncherArgv"];
  if (typeof fn !== "function") {
    throw new UpstreamUnavailable("mockWorkerLauncherArgv", "C6 (V4b-2)", "not exported yet; the process check then cannot judge start membership");
  }
  return (await (fn as () => Promise<{ argv: string[]; argv_sha256: string }>)()) as { argv: string[]; argv_sha256: string };
}

export interface FixtureScenarioEntry {
  fixture: string;
  scenario: string;
  prd_scenario: string | null;
  base_commit: string | null;
  acceptance: { command_id: string; argv: string[] } | null;
}

/** The C7a fixture inventory: TRUSTED.lock plus each fixture manifest. */
export async function fixtureInventory(): Promise<FixtureScenarioEntry[]> {
  const lockPath = "fixtures/TRUSTED.lock";
  if (!existsSync(lockPath)) throw new UpstreamUnavailable("fixture inventory", "C7a (R16)", "fixtures/TRUSTED.lock missing");
  const lock = JSON.parse(await readFile(lockPath, "utf8")) as {
    entries?: Array<{ name: string; manifest_sha256: string; scenarios: Array<{ id: string; base_commit: string }> }>;
  };
  const entries: FixtureScenarioEntry[] = [];
  for (const entry of lock.entries ?? []) {
    const manifestPath = `fixtures/${entry.name}/cimedic.json`;
    let prd: string | null = null;
    let acceptance: FixtureScenarioEntry["acceptance"] = null;
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
        scenarios?: Array<{ id: string; prd_scenario?: string }>;
        acceptance?: { command_id: string; argv: string[] };
      };
      const scenario = manifest.scenarios?.find((s) => s.id === entry.scenarios[0]?.id);
      prd = scenario?.prd_scenario ?? null;
      acceptance = manifest.acceptance ? { command_id: manifest.acceptance.command_id, argv: manifest.acceptance.argv } : null;
    }
    for (const scenario of entry.scenarios) {
      entries.push({ fixture: entry.name, scenario: scenario.id, prd_scenario: prd, base_commit: scenario.base_commit, acceptance });
    }
  }
  return entries;
}

/** Submits one Goal through the C7 CLI (`goal submit --wait`) and returns its id. */
export async function submitGoalViaCli(args: {
  fixture: string;
  scenario: string;
  runLabel: string;
  evidenceFile?: string;
  objectiveFile?: string;
  workerOutputFile?: string;
  timeout_s: number;
}): Promise<{ goal_id: string; exit_code: number; stdout: string }> {
  const cli = ["npm", "run", "--silent", "cli", "--", "goal", "submit", "--fixture", args.fixture, "--scenario", args.scenario, "--run-label", args.runLabel, "--wait", "--timeout", String(args.timeout_s)];
  if (args.evidenceFile) cli.push("--evidence-file", args.evidenceFile);
  if (args.objectiveFile) cli.push("--objective-file", args.objectiveFile);
  if (args.workerOutputFile) cli.push("--worker-output-file", args.workerOutputFile);
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync(cli[0]!, cli.slice(1), { encoding: "utf8", timeout: args.timeout_s * 1000 + 60000 });
  const stdout = result.stdout ?? "";
  const match = /(?:created|replayed) (g_[0-9A-HJKMNP-TV-Z]{26})/.exec(stdout);
  if (!match) {
    throw new UpstreamUnavailable("goal submit", "C7 local-ci", `exit ${String(result.status)}; ${(result.stderr ?? stdout).trim().split("\n").pop() ?? "no output"}`);
  }
  return { goal_id: match[1]!, exit_code: result.status ?? 0, stdout };
}

/** Fetches a Goal's trace through the C7 CLI (`trace <goal> --json`). */
export async function fetchTraceViaCli(goalId: string): Promise<{ events: unknown[]; chain: { ok: boolean; reason: string | null; first_bad_seq: number | null } }> {
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync("npm", ["run", "--silent", "cli", "--", "trace", goalId, "--json"], { encoding: "utf8", timeout: 60000 });
  if (result.status !== 0) {
    throw new UpstreamUnavailable("trace", "C7 CLI", `exit ${String(result.status)}; ${(result.stderr ?? "").trim()}`);
  }
  const parsed = JSON.parse(result.stdout) as { events?: unknown[]; chain?: { ok: boolean; reason: string | null; first_bad_seq: number | null } };
  return {
    events: parsed.events ?? [],
    chain: parsed.chain ?? { ok: false, reason: "trace missing chain", first_bad_seq: null },
  };
}

/** The data dir the lifecycle recorder writes to (C1 config default `./data`). */
export function dataDir(): string {
  return process.env["CIMEDIC_DATA_DIR"] ?? "./data";
}
