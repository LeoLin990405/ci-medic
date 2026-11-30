// Paths into the repository under test and per-test temporary directories.
// Tests never write inside REPO_ROOT; every sample is built under os.tmpdir().
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach } from "vitest";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export function repoPath(rel: string): string {
  return join(REPO_ROOT, rel);
}

/** Returns the absolute path of a repository file, or fails the case as `missing module <rel>`. */
export function requireFile(rel: string): string {
  const abs = repoPath(rel);
  if (!existsSync(abs)) throw new Error(`missing module ${rel}`);
  return abs;
}

/** Fails the case as `missing module <label>` unless one of the candidate files exists. */
export function requireOneOf(label: string, rels: readonly string[]): string {
  for (const rel of rels) {
    const abs = repoPath(rel);
    if (existsSync(abs)) return abs;
  }
  throw new Error(`missing module ${label}`);
}

/** Registers an afterEach cleanup and returns a factory for fresh temporary directories. */
export function useTmpDirs(): (label: string) => string {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  return (label: string) => {
    const dir = mkdtempSync(join(tmpdir(), `c1-${label}-`));
    dirs.push(dir);
    return dir;
  };
}
