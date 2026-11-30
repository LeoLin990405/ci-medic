// importOrFail(modulePath, name): load one export of the system under test through a
// stable entry. A missing module or export becomes an error inside the test case
// (`missing module <path>` / `missing export <name>`), never a collection error.
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { repoPath } from "./repo.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function importOrFail<T = any>(modulePath: string, name: string): Promise<T> {
  const abs = repoPath(modulePath);
  if (!existsSync(abs)) throw new Error(`missing module ${modulePath}`);
  const mod = (await import(pathToFileURL(abs).href)) as Record<string, unknown>;
  if (!(name in mod) || mod[name] === undefined) {
    throw new Error(`missing export ${name} (${modulePath})`);
  }
  return mod[name] as T;
}

/** Loads several exports of one module; fails on the first missing one. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function importAllOrFail<T = Record<string, any>>(
  modulePath: string,
  names: readonly string[],
): Promise<T> {
  const out: Record<string, unknown> = {};
  for (const name of names) out[name] = await importOrFail(modulePath, name);
  return out as T;
}
