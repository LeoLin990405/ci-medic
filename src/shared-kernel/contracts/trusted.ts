// Fixture resolution. Callers pass filesystem facts. This module does not open files.
// Every scenario mock must inline `text`: a JSON object with a known `mode`.
// Patch mode, a `patch` field, or any trusted tree also requires that exact
// patch file in `entries`. Missing, unreadable, or mismatched text is
// `manifest_untrusted`.
import { join } from "node:path";
import { jcs, sha256hex } from "../hash-chain.js";

export interface FileFact {
  path?: string;
  realpath?: string | null;
  isSymlink?: boolean;
  isFile?: boolean;
  /** Mock file bytes. Required on every scenario mock. */
  text?: string;
}

/** Facts the caller gathered. `manifest` and `refs` match the acceptance harness (a map keyed by relpath). */
export interface FsFacts {
  repoRoot: string;
  fixturesRoot: string;
  fixturesRootConfigured?: string;
  manifest?: FileFact;
  /** Obsolete. Mock text is required on every scenario, whether or not this is set. */
  requireMockText?: boolean;
  manifestPath?: string;
  manifestRealpath?: string | null;
  manifestIsSymlink?: boolean;
  refs?: FileFact[] | Record<string, FileFact>;
}

interface Scenario {
  id?: string;
  base_commit?: string;
  script?: unknown;
  mock?: unknown;
}

interface RefEntry {
  key: string;
  fact: FileFact;
}

interface Manifest {
  name?: string;
  allowed_scope?: string[];
  acceptance?: { command_id?: string; argv?: unknown };
  scenarios?: Scenario[];
}

interface LockScenario {
  id?: string;
  trusted_trees?: unknown;
}

interface LockEntry {
  manifest_sha256?: string;
  scenarios?: LockScenario[];
}

export interface TrustedTarget {
  origin: "fixture";
  manifest_sha256: string;
  argv: unknown;
  argv_sha256: string;
}

export interface TrustedFailure {
  code: string;
  origin?: string;
}

function fail(code: string): TrustedFailure {
  return { code };
}

function inside(dir: string, target: string | null | undefined): boolean {
  if (!dir || !target) return false;
  const prefix = dir.endsWith("/") ? dir : `${dir}/`;
  return target === dir || target.startsWith(prefix);
}

function manifestFact(facts: FsFacts): FileFact {
  if (facts.manifest) return facts.manifest;
  const fact: FileFact = {};
  if (facts.manifestPath !== undefined) fact.path = facts.manifestPath;
  if (facts.manifestRealpath !== undefined) fact.realpath = facts.manifestRealpath;
  if (facts.manifestIsSymlink !== undefined) fact.isSymlink = facts.manifestIsSymlink;
  return fact;
}

function refEntries(refs: FsFacts["refs"]): RefEntry[] {
  if (!refs) return [];
  if (Array.isArray(refs)) {
    return refs.map((fact, index) => ({ key: typeof fact.path === "string" ? fact.path : String(index), fact }));
  }
  return Object.entries(refs).map(([key, fact]) => ({ key, fact }));
}

function slash(value: string): string {
  return value.replaceAll("\\", "/");
}

/** `fact.path`, when the caller set it, must be `rel` or an absolute path ending in `/rel`. */
function pathMatches(fact: FileFact, rel: string): boolean {
  if (typeof fact.path !== "string") return true;
  const path = slash(fact.path);
  const want = slash(rel);
  if (path.length === 0 || want.length === 0) return false;
  return path === want || path.endsWith(`/${want}`);
}

function matchesRel(entry: RefEntry, rel: string): boolean {
  const want = slash(rel);
  if (slash(entry.key) !== want) return false;
  return pathMatches(entry.fact, rel);
}

const RELPATH = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._/-]{1,200}$/;
const MOCK_MODES = new Set([
  "patch", "hang", "hang_ignore_term", "crash", "edit_tests", "out_of_scope",
  "noop", "loop_tool", "silent_hang", "slow_progress", "flood_output",
]);

function validRel(value: unknown): value is string {
  return typeof value === "string" && RELPATH.test(value);
}

function factOk(fact: FileFact, home: string): boolean {
  return fact.isSymlink === false && fact.isFile === true && inside(home, fact.realpath);
}

/** `fact.realpath` must name the same relative file as the ref key. No directory is opened. */
function realpathMatches(fact: FileFact, rel: string): boolean {
  if (typeof fact.realpath !== "string") return false;
  const path = slash(fact.realpath);
  const want = slash(rel);
  return path === want || path.endsWith(`/${want}`);
}

function refOk(entry: RefEntry, home: string): boolean {
  return validRel(entry.key) && factOk(entry.fact, home) && pathMatches(entry.fact, entry.key) && realpathMatches(entry.fact, entry.key);
}

function hasRel(entries: RefEntry[], rel: unknown, home: string): boolean {
  if (!validRel(rel)) return false;
  const hit = entries.find((entry) => matchesRel(entry, rel));
  return Boolean(hit && refOk(hit, home));
}

function matchingLock(lockEntry: LockEntry, id: unknown): LockScenario | undefined {
  if (typeof id !== "string" || !Array.isArray(lockEntry.scenarios)) return undefined;
  return lockEntry.scenarios.find((item) => item.id === id);
}

/** Lock trees that still obligate a named patch file. An unknown scenario has none. */
function trustedTreeCount(lockEntry: LockEntry, scenario: Scenario): number {
  const locked = matchingLock(lockEntry, scenario.id);
  return Array.isArray(locked?.trusted_trees) ? locked.trusted_trees.length : 0;
}

/**
 * Inlined text must be an object with a known `mode`. Patch mode, a `patch`
 * field, or any trusted tree requires that exact patch file in `entries`.
 * Missing text is untrusted. There is no lock-count fallback.
 */
function mockOk(
  entries: RefEntry[],
  mockRel: unknown,
  home: string,
  lockEntry: LockEntry,
  scenario: Scenario,
): boolean {
  if (!validRel(mockRel)) return false;
  const hit = entries.find((entry) => matchesRel(entry, mockRel));
  if (!hit || !refOk(hit, home)) return false;
  const fact = hit.fact;
  if (typeof fact.text !== "string") return false;
  let mock: { mode?: unknown; patch?: unknown };
  try {
    mock = JSON.parse(fact.text) as { mode?: unknown; patch?: unknown };
  } catch {
    return false;
  }
  if (!mock || typeof mock !== "object" || Array.isArray(mock)) return false;
  if (typeof mock.mode !== "string" || !MOCK_MODES.has(mock.mode)) return false;
  if (mock.mode === "patch" || mock.patch !== undefined || trustedTreeCount(lockEntry, scenario) > 0) {
    return typeof mock.patch === "string" && hasRel(entries, mock.patch, home);
  }
  return true;
}

function bytesText(bytes: { toString(encoding: "utf8"): string } | string): string {
  return typeof bytes === "string" ? bytes : bytes.toString("utf8");
}

/** Hash the raw bytes. A Buffer is not decoded before the digest. */
function manifestDigest(bytes: { toString(encoding: "utf8"): string } | string | Uint8Array): string {
  if (typeof bytes === "string" || bytes instanceof Uint8Array) return sha256hex(bytes);
  return sha256hex(bytes.toString("utf8"));
}

/**
 * Returns origin "fixture" only when the manifest is the repo's own fixtures tree,
 * the bytes match the lock, and scenario, command, and scope all agree.
 */
/**
 * `worktree` only for a fixture whose container flag is explicitly off.
 * A missing flag is `container`.
 */
export function requiredSandbox(
  target: { origin?: string },
  flags: { "sandbox.container"?: boolean },
): "worktree" | "container" {
  if (target.origin === "fixture" && flags["sandbox.container"] === false) return "worktree";
  return "container";
}

export function resolveTrustedTarget(
  request: { target?: { fixture?: string; scenario?: string; base_commit?: string; allowed_scope?: string[] }; acceptance?: { command_id?: string } },
  manifestBytes: { toString(encoding: "utf8"): string } | string,
  lockEntry: LockEntry,
  facts: FsFacts,
): TrustedTarget | TrustedFailure {
  const manifestFile = manifestFact(facts);
  if (manifestFile.isSymlink !== false || manifestFile.isFile !== true) return fail("manifest_untrusted");
  if (facts.fixturesRoot !== join(facts.repoRoot, "fixtures")) return fail("manifest_untrusted");

  let manifest: Manifest;
  try {
    manifest = JSON.parse(bytesText(manifestBytes)) as Manifest;
  } catch {
    return fail("manifest_untrusted");
  }
  const name = typeof manifest.name === "string" ? manifest.name : "";
  const home = join(facts.fixturesRoot, name);
  if (!inside(home, manifestFile.realpath)) return fail("manifest_untrusted");
  const digest = manifestDigest(manifestBytes);
  if (digest !== lockEntry.manifest_sha256) return fail("manifest_changed");
  const scenarios = Array.isArray(manifest.scenarios) ? manifest.scenarios : [];
  const entries = refEntries(facts.refs);
  if (entries.length === 0) return fail("manifest_untrusted");
  for (const entry of entries) {
    if (!refOk(entry, home)) return fail("manifest_untrusted");
  }
  for (const scenario of scenarios) {
    if (!hasRel(entries, scenario.script, home) || !hasRel(entries, scenario.mock, home)) {
      return fail("manifest_untrusted");
    }
  }

  const ids = scenarios.map((scenario) => scenario.id);
  if (new Set(ids).size !== ids.length) return fail("duplicate_scenario");

  const wanted = request.target?.scenario;
  const scenario = scenarios.find((item) => item.id === wanted);
  if (!scenario) return fail("unknown_scenario");
  if (scenario.base_commit !== request.target?.base_commit) return fail("base_commit_mismatch");
  if (manifest.acceptance?.command_id !== request.acceptance?.command_id) return fail("unknown_command");

  const allowed = new Set(manifest.allowed_scope ?? []);
  for (const glob of request.target?.allowed_scope ?? []) {
    if (!allowed.has(glob)) return fail("scope_not_in_manifest");
  }

  for (const item of scenarios) {
    if (!mockOk(entries, item.mock, home, lockEntry, item)) return fail("manifest_untrusted");
  }

  const argv = manifest.acceptance?.argv;
  return { origin: "fixture", manifest_sha256: digest, argv, argv_sha256: sha256hex(jcs(argv)) };
}
