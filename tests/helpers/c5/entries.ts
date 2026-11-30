// Stable entry points for the C5 acceptance tests (docs/changes/c5-reasoning, design.md §3 and §7).
// Every product call goes through one of these paths or through `contracts/`. A missing module or
// export becomes an error inside the test case (`missing module …` / `missing export …`), never a
// collection error. Names that the specs do not fix are listed as QUESTIONs in the tester T2 report.
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { importOrFail } from "../importOrFail.js";
import { repoPath, requireFile } from "../repo.js";

export const ENTRY = {
  // design.md §3: public entry of the reasoning context
  reasoning: "src/reasoning/index.ts",
  // design.md §3 / §7: test-only fault injection (importable by tests only)
  reasoningTesting: "src/reasoning/testing.ts",
  // start-up scenarios with exit code 78 (C5-CTX-02b, C5-SCR-02a, C5-FAC-01a [bad-script])
  hostMain: "src/main.ts",
  // C2 port factory (docs/changes/c2-event-store/specs/store-port.md): C5-GV-01a
  infra: "src/infra/index.ts",
  infraStoreFactory: "src/infra/store/factory.ts",
} as const;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** One export of `src/reasoning/index.ts` (ports, factories, ContextBuilder, GoalView). */
export function reasoning(name: string): Promise<Any> {
  return importOrFail(ENTRY.reasoning, name);
}

/** Several exports of `src/reasoning/index.ts`; fails on the first missing one. */
export async function reasoningAll(names: readonly string[]): Promise<Record<string, Any>> {
  const mod = await reasoningModule();
  const out: Record<string, Any> = {};
  for (const name of names) {
    if (mod[name] === undefined) throw new Error(`missing export ${name} (${ENTRY.reasoning})`);
    out[name] = mod[name];
  }
  return out;
}

/** The namespace of `src/reasoning/index.ts`; fails as `missing module …` when the entry is absent. */
export async function reasoningModule(): Promise<Record<string, Any>> {
  const abs = repoPath(ENTRY.reasoning);
  if (!existsSync(abs)) throw new Error(`missing module ${ENTRY.reasoning}`);
  return (await import(pathToFileURL(abs).href)) as Record<string, Any>;
}

/**
 * The first defined export among `names`. Used only where the specs leave a constructor name open
 * (each use is a QUESTION in the tester report); `undefined` when none exists.
 */
export async function reasoningOneOf(names: readonly string[]): Promise<Any> {
  const mod = await reasoningModule();
  for (const name of names) if (mod[name] !== undefined) return mod[name];
  return undefined;
}

/** One export of `src/reasoning/testing.ts` (fault injection hooks). */
export function reasoningTesting(name: string): Promise<Any> {
  return importOrFail(ENTRY.reasoningTesting, name);
}

/** C2's `EventStoreFactory`: the infra entry first, the module path named by the C2 spec second. */
export function eventStoreFactory(): Promise<Any> {
  return importOneOf([ENTRY.infra, ENTRY.infraStoreFactory], "EventStoreFactory");
}

async function importOneOf(paths: readonly string[], name: string): Promise<Any> {
  let last: unknown;
  for (const rel of paths) {
    try {
      return await importOrFail(rel, name);
    } catch (e) {
      last = e;
      if (!existsSync(repoPath(rel))) continue; // module absent: try the next candidate
      throw e; // module present but export missing: a real `missing export`
    }
  }
  throw last;
}

/** Fails the case as `missing module …` until the composition root and its npm script exist. */
export function requireHost(): void {
  requireFile(ENTRY.hostMain);
}
