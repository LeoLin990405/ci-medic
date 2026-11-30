// Stable entry points of the system under test used by the C7 acceptance tests.
//
// Every module path here is either named by the C7/C1/C2 specs (CLI npm scripts, the two
// composition roots, `contracts/`, `fixtures/`) or is a context's public `index.ts`. Test-only
// composition (`createControlPlane`, `runCli`) is expected in a context's test-only entry
// (`src/<context>/testing.ts`), the same pattern C1 (`src/shared-kernel/testing/fakes/index.ts`)
// and C6 (`src/execution/testing.ts`) use. A missing module or export becomes an error inside the
// test case (`missing module …` / `missing export …`), never a collection error.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { importOrFail } from "../importOrFail.js";
import { REPO_ROOT, repoPath, requireFile, requireOneOf } from "../repo.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export const C7_ENTRY = {
  control: "src/control/index.ts",
  orchestration: "src/orchestration/index.ts",
  audit: "src/audit/index.ts",
  intake: "src/intake/index.ts",
  infra: "src/infra/index.ts",
  hostMain: "src/main.ts",
  cliMain: "src/cli-main.ts",
  openapi: "contracts/openapi/v1.yaml",
  fixturesDir: "fixtures",
  fixturesLock: "fixtures/TRUSTED.lock",
  approvedCommands: "fixtures/APPROVED-COMMANDS.json",
  manifestSchema: "contracts/fixture-manifest.v1.schema.json",
} as const;

/** Candidate files for each context's test-only entry, in order of preference. */
const TESTING: Record<"control" | "orchestration" | "intake", readonly string[]> = {
  control: ["src/control/testing.ts", "src/control/testing/index.ts"],
  orchestration: ["src/orchestration/testing.ts", "src/orchestration/testing/index.ts"],
  intake: ["src/intake/testing.ts", "src/intake/testing/index.ts"],
};

/** An export of a context's public `index.ts`. */
export const control = (name: string): Promise<Any> => importOrFail(C7_ENTRY.control, name);
export const orchestration = (name: string): Promise<Any> => importOrFail(C7_ENTRY.orchestration, name);
export const audit = (name: string): Promise<Any> => importOrFail(C7_ENTRY.audit, name);
export const intake = (name: string): Promise<Any> => importOrFail(C7_ENTRY.intake, name);

/** An export of a context's test-only entry. */
export async function testing(context: keyof typeof TESTING, name: string): Promise<Any> {
  const candidates = TESTING[context];
  const abs = requireOneOf(candidates[0] as string, candidates);
  return importOrFail(relative(REPO_ROOT, abs), name);
}

/** A whole repository module (every export), for enumerating registries; `missing module …` until it exists. */
export async function loadModule(rel: string): Promise<Any> {
  return import(pathToFileURL(requireFile(rel)).href);
}

/**
 * C2's `EventStoreFactory` (kinds `postgres`, `fake`). Recommended home: the infra context's public
 * entry; `src/infra/store/factory.ts` is the file the C2 spec names and is tried second.
 */
export async function eventStoreFactory(): Promise<Any> {
  const candidates: Array<readonly [string, string]> = [
    [C7_ENTRY.infra, "EventStoreFactory"],
    ["src/infra/store/factory.ts", "EventStoreFactory"],
    [C7_ENTRY.orchestration, "EventStoreFactory"],
  ];
  for (const [file, name] of candidates) {
    if (!existsSync(repoPath(file))) continue;
    try {
      return await importOrFail(file, name);
    } catch {
      // not exported here: try the next candidate
    }
  }
  return importOrFail(C7_ENTRY.infra, "EventStoreFactory");
}

/**
 * The command line of an npm script (`package.json` `scripts.<name>`), after checking that the
 * given entry files exist. Fails the case as `missing module …` until everything is in place.
 */
export function npmScript(name: string, entries: readonly string[] = []): string {
  for (const entry of entries) requireFile(entry);
  const pkg = JSON.parse(readFileSync(requireFile("package.json"), "utf8")) as { scripts?: Record<string, string> };
  const script = pkg.scripts?.[name];
  if (!script) throw new Error(`missing module package.json scripts.${name}`);
  return script;
}

/** The shipped OpenAPI document, parsed as YAML (C1 pins the `yaml` package; before it is installed this is missing_module). */
export async function readOpenapi(): Promise<Any> {
  const text = readFileSync(requireFile(C7_ENTRY.openapi), "utf8");
  try {
    const mod: Any = await import("yaml");
    return (mod.default ?? mod).parse(text);
  } catch {
    throw new Error("missing module yaml (C1 product dependency)");
  }
}

/** JSON schema files under `contracts/` whose relative path contains `needle` (for schemas the spec does not name). */
export function contractFiles(needle: string): string[] {
  const root = requireFile("contracts");
  const out: string[] = [];
  const walk = (dir: string, rel: string): void => {
    for (const entry of readdirSync(dir).sort()) {
      const abs = join(dir, entry);
      const r = rel ? `${rel}/${entry}` : entry;
      if (statSync(abs).isDirectory()) walk(abs, r);
      else if (r.includes(needle) && entry.endsWith(".json")) out.push(r);
    }
  };
  walk(root, "");
  return out;
}
