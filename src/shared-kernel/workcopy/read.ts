// Regular-file reads for callers that already proved a path. workcopy is the shared-kernel IO pocket.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

export interface RegularRead {
  realpath: string;
  home: string;
}

function inside(home: string, target: string): boolean {
  const prefix = home.endsWith("/") ? home : `${home}/`;
  return target === home || target.startsWith(prefix);
}

/**
 * Open `path` without following a final symlink, and return its text only when
 * the opened file is the regular file `expected.realpath` inside `expected.home`.
 */
export function readRegularText(path: string, expected?: RegularRead): string | undefined {
  let fd: number | undefined;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    fd = openSync(path, flags);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > 32 * 1024 * 1024) return undefined;
    const listed = lstatSync(path);
    if (listed.isSymbolicLink() || listed.dev !== info.dev || listed.ino !== info.ino) return undefined;
    if (expected) {
      const real = realpathSync(path);
      if (!inside(expected.home, real)) return undefined;
      if (real !== expected.realpath) return undefined;
    }
    return readFileSync(fd, "utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* the descriptor is already closed */ }
    }
  }
}

export interface GatheredFileFact {
  path: string;
  realpath: string;
  isSymlink: boolean;
  isFile: boolean;
  text?: string;
}

export interface GatheredFixtureFacts {
  repoRoot: string;
  fixturesRoot: string;
  manifest: GatheredFileFact;
  refs: Record<string, GatheredFileFact>;
}

function safeRel(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= 200
    && !value.startsWith("/")
    && !value.split("/").includes("..");
}

function describeFile(abs: string, home: string): GatheredFileFact {
  try {
    const info = lstatSync(abs);
    if (info.isSymbolicLink()) return { path: abs, realpath: abs, isSymlink: true, isFile: false };
    if (!info.isFile()) return { path: abs, realpath: abs, isSymlink: false, isFile: false };
    const real = realpathSync(abs);
    if (!inside(home, real)) return { path: abs, realpath: real, isSymlink: false, isFile: false };
    const text = readRegularText(abs, { realpath: real, home });
    if (text === undefined) return { path: abs, realpath: real, isSymlink: false, isFile: true };
    return { path: abs, realpath: real, isSymlink: false, isFile: true, text };
  } catch {
    return { path: abs, realpath: abs, isSymlink: false, isFile: false };
  }
}

/**
 * Facts for `resolveTrustedTarget`. Symlinks are reported and not followed.
 * Mock text is inlined so the pure resolver can check the patch without opening files.
 */
export function gatherFixtureFacts(input: { repoRoot: string; manifestPath: string }): GatheredFixtureFacts | undefined {
  if (!input || typeof input.repoRoot !== "string" || typeof input.manifestPath !== "string") return undefined;
  let repoRoot: string;
  try {
    if (lstatSync(input.repoRoot).isSymbolicLink()) return undefined;
    repoRoot = realpathSync(input.repoRoot);
  } catch {
    return undefined;
  }
  const fixturesRoot = join(repoRoot, "fixtures");
  try {
    const rootInfo = lstatSync(fixturesRoot);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  let manifestInfo: ReturnType<typeof lstatSync>;
  try {
    manifestInfo = lstatSync(input.manifestPath);
  } catch {
    return undefined;
  }
  if (manifestInfo.isSymbolicLink() || !manifestInfo.isFile()) return undefined;
  let manifestReal: string;
  try {
    manifestReal = realpathSync(input.manifestPath);
  } catch {
    return undefined;
  }
  const text = readRegularText(input.manifestPath, { realpath: manifestReal, home: repoRoot });
  if (text === undefined) return undefined;
  let manifest: { name?: unknown; scenarios?: Array<{ script?: unknown; mock?: unknown }> };
  try {
    manifest = JSON.parse(text) as { name?: unknown; scenarios?: Array<{ script?: unknown; mock?: unknown }> };
  } catch {
    return undefined;
  }
  if (typeof manifest.name !== "string" || manifest.name.length === 0 || manifest.name.includes("..")) return undefined;
  const home = join(fixturesRoot, manifest.name);
  if (!inside(home, manifestReal)) return undefined;
  const refs: Record<string, GatheredFileFact> = {};
  const rels = new Set<string>();
  const required = new Set<string>();
  for (const scenario of Array.isArray(manifest.scenarios) ? manifest.scenarios : []) {
    if (safeRel(scenario.script)) {
      rels.add(scenario.script);
      required.add(scenario.script);
    }
    if (safeRel(scenario.mock)) {
      rels.add(scenario.mock);
      required.add(scenario.mock);
    }
  }
  for (const rel of rels) {
    const fact = describeFile(join(home, rel), home);
    if (required.has(rel) && fact.isFile && !fact.isSymlink && fact.text === undefined) return undefined;
    refs[rel] = fact;
    if (!fact.isFile || fact.isSymlink || fact.text === undefined) continue;
    if (!rel.endsWith(".json")) continue;
    let parsed: { patch?: unknown };
    try {
      parsed = JSON.parse(fact.text) as { patch?: unknown };
    } catch {
      continue;
    }
    if (safeRel(parsed.patch) && !rels.has(parsed.patch)) rels.add(parsed.patch);
  }
  return {
    repoRoot,
    fixturesRoot,
    manifest: { path: input.manifestPath, realpath: manifestReal, isSymlink: false, isFile: true },
    refs,
  };
}
