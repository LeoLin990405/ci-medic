// Real fail-closed fixture trust verifier & mock mode resolver backed by C1 resolveTrustedTarget + verifyWorkCopy
// (D-6, C1-CON-15, C7-FIX-01, R2-5). Aligns with repo fixtures/TRUSTED.lock (`entries`) and `cimedic.json`.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveTrustedTarget, verifyWorkCopy } from "../../../shared-kernel/index.js";
import type { ClaimedCommand, GoalSnapshot } from "../../ports/executor-context.js";
import type { BaseCommitKind, StartWorkerPayload, TrustCheckResult } from "../../application/start-worker-executor.js";

export interface FixtureTrustConfig {
  readonly repoRoot?: string;
  readonly fixturesRoot?: string;
  readonly trustedLockPath?: string;
}

interface LockTreeExpectation {
  readonly ids_sha256: string;
  readonly all_ok: boolean;
}

interface LockScenario {
  readonly id?: string;
  readonly base_commit?: string;
  readonly base_tree?: string;
  readonly trusted_trees?: string[];
  readonly expected?: Readonly<Record<string, LockTreeExpectation>>;
}

interface LockEntry {
  readonly name?: string;
  readonly manifest_sha256?: string;
  readonly scenarios?: LockScenario[];
}

interface TrustedLockFile {
  readonly entries?: LockEntry[];
  readonly fixtures?: Record<string, LockEntry> | LockEntry[];
}

interface FileFact {
  readonly path: string;
  readonly realpath: string | null;
  readonly isSymlink: boolean;
  readonly isFile: boolean;
  /** Mock descriptor bytes. `resolveTrustedTarget` requires this on every scenario mock. */
  readonly text?: string;
}

interface ManifestScenarioRef {
  readonly id?: string;
  readonly script?: string;
  readonly mock?: string;
}

const MAX_TRUST_FILE_BYTES = 1024 * 1024;
const TRUST_READ_CHUNK_BYTES = 64 * 1024;

const fsReadSync = (
  fs as unknown as {
    readSync(
      fd: number,
      buffer: Uint8Array,
      offset: number,
      length: number,
      position: number | null,
    ): number;
  }
).readSync;

function isAbsolutePath(p: string): boolean {
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p);
}

function isSafePathRelative(rel: string): boolean {
  if (rel === "" || rel === ".") return true;
  if (rel.startsWith("..") || isAbsolutePath(rel)) return false;
  const segments = rel.split(path.sep);
  return segments.every((s) => s !== ".." && s !== ".");
}

function verifyNonSymlinkPathWithin(
  trustedRootReal: string,
  targetPath: string,
  expectDir: boolean,
): { readonly ok: true; readonly resolvedPath: string } | { readonly ok: false; readonly reason: string } {
  const absTarget = path.resolve(targetPath);
  const rel = path.relative(trustedRootReal, absTarget);
  if (!isSafePathRelative(rel)) {
    return { ok: false, reason: "outside_root" };
  }
  const segments = rel === "" || rel === "." ? [] : rel.split(path.sep).filter((s) => s.length > 0);
  let cursor = trustedRootReal;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i] ?? "";
    cursor = path.join(cursor, seg);
    let st: ReturnType<typeof fs.lstatSync>;
    try {
      st = fs.lstatSync(cursor);
    } catch {
      return { ok: false, reason: "missing_or_unreadable" };
    }
    if (st.isSymbolicLink()) {
      return { ok: false, reason: "symlink_ancestor_or_leaf" };
    }
    const isLast = i === segments.length - 1;
    if (!isLast) {
      if (!st.isDirectory()) return { ok: false, reason: "non_directory_ancestor" };
    } else if (expectDir) {
      if (!st.isDirectory()) return { ok: false, reason: "not_a_directory" };
    } else {
      if (!st.isFile()) return { ok: false, reason: "not_a_regular_file" };
    }
  }
  let realLeaf: string;
  try {
    realLeaf = fs.realpathSync(cursor);
  } catch {
    return { ok: false, reason: "realpath_failed" };
  }
  const prefix = trustedRootReal.endsWith(path.sep) ? trustedRootReal : `${trustedRootReal}${path.sep}`;
  if (realLeaf !== trustedRootReal && !realLeaf.startsWith(prefix)) {
    return { ok: false, reason: "outside_root" };
  }
  return { ok: true, resolvedPath: realLeaf };
}

function readRegularFileFdBounded(
  absPath: string,
  maxBytes = MAX_TRUST_FILE_BYTES,
): { readonly ok: true; readonly bytes: Uint8Array } | { readonly ok: false; readonly reason: string } {
  const flags =
    (fs.constants.O_RDONLY ?? 0) |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(absPath, flags);
  } catch {
    return { ok: false, reason: "open_failed" };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, reason: "not_a_regular_file" };
    }
    const statSize = Number((st as { size?: number }).size ?? 0);
    if (statSize > maxBytes) {
      return { ok: false, reason: "file_too_large" };
    }
    const chunk = new Uint8Array(Math.min(TRUST_READ_CHUNK_BYTES, Math.max(1, statSize + 1)));
    const parts: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const n = fsReadSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        return { ok: false, reason: "file_too_large" };
      }
      const copy = new Uint8Array(n);
      copy.set(chunk.subarray(0, n));
      parts.push(copy);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.byteLength;
    }
    return { ok: true, bytes: out };
  } catch {
    return { ok: false, reason: "read_failed" };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

function loadLockEntry(lockPath: string, fixtureName: string): LockEntry | null {
  let st: ReturnType<typeof fs.lstatSync>;
  try {
    st = fs.lstatSync(lockPath);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile()) return null;
  const read = readRegularFileFdBounded(lockPath, MAX_TRUST_FILE_BYTES);
  if (!read.ok) return null;
  let parsed: TrustedLockFile;
  try {
    parsed = JSON.parse(Buffer.from(read.bytes).toString("utf8")) as TrustedLockFile;
  } catch {
    return null;
  }
  if (Array.isArray(parsed.entries)) {
    return parsed.entries.find((entry) => entry.name === fixtureName) ?? null;
  }
  const fixtures = parsed.fixtures;
  if (!fixtures) return null;
  if (Array.isArray(fixtures)) {
    return fixtures.find((entry) => entry.name === fixtureName) ?? null;
  }
  return fixtures[fixtureName] ?? null;
}

function confinedFileFact(fixtureDirReal: string, relRef: string): FileFact {
  const candidatePath = path.join(fixtureDirReal, relRef);
  if (isAbsolutePath(relRef)) {
    return { path: candidatePath, realpath: null, isSymlink: false, isFile: false };
  }
  const checked = verifyNonSymlinkPathWithin(fixtureDirReal, candidatePath, false);
  if (!checked.ok) {
    // Report symlink/escape explicitly without opening or reading any outside path!
    return {
      path: candidatePath,
      realpath: null,
      isSymlink: checked.reason === "symlink_ancestor_or_leaf",
      isFile: false,
    };
  }
  return {
    path: candidatePath,
    realpath: checked.resolvedPath,
    isSymlink: false,
    isFile: true,
  };
}

function gatherManifestRefs(fixtureDirReal: string, manifestText: string): Record<string, FileFact> {
  const refs: Record<string, FileFact> = {};
  let parsed: { scenarios?: ManifestScenarioRef[] };
  try {
    parsed = JSON.parse(manifestText) as { scenarios?: ManifestScenarioRef[] };
  } catch {
    return refs;
  }
  const scenarios = Array.isArray(parsed.scenarios) ? parsed.scenarios : [];
  for (const sc of scenarios) {
    if (typeof sc.script === "string" && sc.script.length > 0) {
      refs[sc.script] = confinedFileFact(fixtureDirReal, sc.script);
    }
    if (typeof sc.mock === "string" && sc.mock.length > 0) {
      const mockFact = confinedFileFact(fixtureDirReal, sc.mock);
      refs[sc.mock] = mockFact;
      // R7-05 (A2 C4): ONLY open/read mock descriptor AFTER ancestor & realpath confinement succeeded,
      // and strictly via O_RDONLY|O_NOFOLLOW|O_NONBLOCK + 1 MiB fstat bound!
      if (mockFact.isFile && !mockFact.isSymlink && mockFact.realpath) {
        const mockRead = readRegularFileFdBounded(mockFact.realpath, MAX_TRUST_FILE_BYTES);
        if (mockRead.ok) {
          try {
            const mockRaw = Buffer.from(mockRead.bytes).toString("utf8").trim();
            refs[sc.mock] = { ...mockFact, text: mockRaw };
            if (mockRaw.startsWith("{")) {
              const mockObj = JSON.parse(mockRaw) as { patch?: unknown; patches?: unknown };
              if (typeof mockObj.patch === "string" && mockObj.patch.length > 0) {
                refs[mockObj.patch] = confinedFileFact(fixtureDirReal, mockObj.patch);
              }
              if (Array.isArray(mockObj.patches)) {
                for (const p of mockObj.patches) {
                  if (typeof p === "string" && p.length > 0) {
                    refs[p] = confinedFileFact(fixtureDirReal, p);
                  }
                }
              }
            }
          } catch {
            // Malformed mock JSON will fail mode resolution / schema validation
          }
        }
      }
    }
  }
  return refs;
}

function resolveConfinedFixtureDir(
  repoRoot: string,
  fixturesRoot: string,
  fixtureName: string,
): { readonly ok: true; readonly repoReal: string; readonly fixturesRootReal: string; readonly fixtureDirReal: string } | { readonly ok: false; readonly reason: string } {
  if (
    !fixtureName ||
    fixtureName === "." ||
    fixtureName === ".." ||
    fixtureName.includes("/") ||
    fixtureName.includes("\\")
  ) {
    return { ok: false, reason: "invalid_fixture_name" };
  }
  let repoReal: string;
  try {
    repoReal = fs.realpathSync(repoRoot);
  } catch {
    return { ok: false, reason: "repo_root_unreadable" };
  }
  // R8-04 (Auditor 2 Imp #3): Enforce canonical <repoRoot>/fixtures confinement BEFORE opening ANY external
  // fixture directory or manifest bytes (never wait until resolveTrustedTarget after reading external files!).
  const expectedFixturesRoot = path.join(repoReal, "fixtures");
  const absFixturesRoot = path.resolve(fixturesRoot);
  const relToRepo = path.relative(repoReal, absFixturesRoot);
  if (!isSafePathRelative(relToRepo) || relToRepo === "" || relToRepo === ".") {
    return { ok: false, reason: "fixtures_root_outside_repo" };
  }
  const checkFixtures = verifyNonSymlinkPathWithin(repoReal, absFixturesRoot, true);
  if (!checkFixtures.ok) {
    return { ok: false, reason: "fixtures_root_symlink" };
  }
  const fixturesRootReal = checkFixtures.resolvedPath;
  if (fixturesRootReal !== expectedFixturesRoot) {
    return { ok: false, reason: "fixtures_root_outside_repo" };
  }
  const fixtureDirCandidate = path.join(fixturesRootReal, fixtureName);
  const checkFixtureDir = verifyNonSymlinkPathWithin(fixturesRootReal, fixtureDirCandidate, true);
  if (!checkFixtureDir.ok) {
    return { ok: false, reason: "fixture_dir_untrusted" };
  }
  return { ok: true, repoReal, fixturesRootReal, fixtureDirReal: checkFixtureDir.resolvedPath };
}

function resolveFixtureManifest(
  goal: GoalSnapshot,
  cmdBaseCommit: string,
  cfg: FixtureTrustConfig,
  baseKind: BaseCommitKind = "fixture",
): { ok: true; lockEntry: LockEntry; manifestBytes: Uint8Array; manifestText: string; fixtureDir: string } | { ok: false; reason: string } {
  if (!cfg.trustedLockPath || !cfg.repoRoot) {
    return { ok: false, reason: "trusted_lock_unconfigured" };
  }
  if (!cmdBaseCommit || !/^[0-9a-f]{40}$/.test(cmdBaseCommit)) {
    return { ok: false, reason: "base_commit_mismatch" };
  }
  // R3-6 (A1 #6 / A2 C7 / C6-INT-02b): For base.kind === "fixture", cmd base commit must equal goal.target.base_commit.
  // For base.kind === "integration" (Step 2+ integrated commits), manifest/lock binding validates against
  // goal.target.base_commit while the exported integration tree is verified against base_tree | trusted_trees below!
  if (baseKind === "fixture" && cmdBaseCommit !== goal.target.base_commit) {
    return { ok: false, reason: "base_commit_mismatch" };
  }
  // R4-7 (A2-C6 / C6-SBX-02a[a]): Strictly bind goal.target.manifest_sha256 to BOTH TRUSTED.lock AND manifest bytes!
  const goalManifestSha = goal.target.manifest_sha256;
  if (typeof goalManifestSha !== "string" || !/^[0-9a-f]{64}$/.test(goalManifestSha)) {
    return { ok: false, reason: "manifest_sha256_mismatch" };
  }
  const fixturesRoot = cfg.fixturesRoot ?? path.join(cfg.repoRoot, "fixtures");
  // R8-04 (Auditor 2 Imp #3): Verify canonical repoRoot/fixtures confinement BEFORE reading any external manifest!
  const confinedDir = resolveConfinedFixtureDir(cfg.repoRoot, fixturesRoot, goal.target.fixture);
  if (!confinedDir.ok) {
    return { ok: false, reason: "manifest_untrusted" };
  }
  const lockEntry = loadLockEntry(cfg.trustedLockPath, goal.target.fixture);
  if (!lockEntry) {
    return { ok: false, reason: "fixture_not_in_trusted_lock" };
  }
  if (lockEntry.manifest_sha256 !== goalManifestSha) {
    return { ok: false, reason: "manifest_sha256_mismatch" };
  }
  const fixtureDir = confinedDir.fixtureDirReal;
  const fact = confinedFileFact(fixtureDir, "cimedic.json");
  if (!fact.isFile || fact.isSymlink || !fact.realpath) {
    return { ok: false, reason: "manifest_untrusted" };
  }
  const manifestRead = readRegularFileFdBounded(fact.realpath, MAX_TRUST_FILE_BYTES);
  if (!manifestRead.ok) {
    return { ok: false, reason: manifestRead.reason === "file_too_large" ? "manifest_too_large" : "manifest_unreadable" };
  }
  const rawManifestBytes = manifestRead.bytes;
  // R5-05 (A2 Imp-rawbytes): Hash raw manifest bytes directly (never re-encoded UTF-8 string)
  const sha256Hasher = createHash("sha256") as unknown as {
    update(data: Uint8Array | string): { digest(encoding: "hex"): string };
  };
  const actualManifestSha = sha256Hasher.update(rawManifestBytes).digest("hex");
  if (actualManifestSha !== goalManifestSha) {
    return { ok: false, reason: "manifest_sha256_mismatch" };
  }
  const manifestText = Buffer.from(rawManifestBytes).toString("utf8");

  const refs = gatherManifestRefs(fixtureDir, manifestText);

  const resolved = resolveTrustedTarget(
    {
      target: {
        fixture: goal.target.fixture,
        ...(goal.target.scenario !== null ? { scenario: goal.target.scenario } : {}),
        // Always bind manifest & lock to the Goal's original fixture base_commit (C6-INT-02b / D-6)
        base_commit: goal.target.base_commit,
        allowed_scope: [...goal.target.allowed_scope],
      },
      acceptance: { command_id: goal.acceptance.command_id },
    },
    manifestText,
    lockEntry,
    {
      repoRoot: confinedDir.repoReal,
      fixturesRoot: confinedDir.fixturesRootReal,
      manifest: fact,
      refs,
    },
  );
  if (!("argv_sha256" in resolved) || resolved.origin !== "fixture") {
    return { ok: false, reason: "code" in resolved ? resolved.code : "manifest_untrusted" };
  }
  if (resolved.manifest_sha256 !== goalManifestSha) {
    return { ok: false, reason: "manifest_sha256_mismatch" };
  }
  if (resolved.argv_sha256 !== goal.acceptance.argv_sha256) {
    return { ok: false, reason: "argv_mismatch" };
  }
  return { ok: true, lockEntry, manifestBytes: rawManifestBytes, manifestText, fixtureDir };
}

function extractManifestTestGlobs(
  manifestText: string,
  scenarioId: string | null,
): { readonly ok: true; readonly testGlobs?: readonly string[] } | { readonly ok: false; readonly reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestText);
  } catch {
    return { ok: false, reason: "manifest_untrusted" };
  }
  if (!parsed || typeof parsed !== "object") {
    return { ok: false, reason: "manifest_untrusted" };
  }
  const obj = parsed as { test_globs?: unknown; scenarios?: unknown };
  let rawGlobs: unknown = obj.test_globs;
  if (scenarioId && Array.isArray(obj.scenarios)) {
    for (const sc of obj.scenarios) {
      if (sc && typeof sc === "object" && (sc as { id?: unknown }).id === scenarioId) {
        const scGlobs = (sc as { test_globs?: unknown }).test_globs;
        if (scGlobs !== undefined) {
          rawGlobs = scGlobs;
        }
        break;
      }
    }
  }
  if (rawGlobs === undefined) {
    return { ok: true };
  }
  if (
    !Array.isArray(rawGlobs) ||
    rawGlobs.length === 0 ||
    !rawGlobs.every((g) => typeof g === "string" && g.trim().length > 0)
  ) {
    return { ok: false, reason: "invalid_manifest_test_globs" };
  }
  return { ok: true, testGlobs: Object.freeze([...(rawGlobs as string[])]) };
}

export interface ResolvedFixtureTrustBundle {
  readonly ok: true;
  readonly lockEntry: LockEntry;
  readonly manifestBytes: Uint8Array;
  readonly scenario: string;
  readonly commandId: string;
  readonly argvSha256: string;
  readonly testGlobs?: readonly string[];
}

export function resolveTrustedFixtureBundle(
  goal: GoalSnapshot,
  cmdBaseCommit: string,
  cfg: FixtureTrustConfig,
  baseKind: BaseCommitKind = "fixture",
): ResolvedFixtureTrustBundle | { readonly ok: false; readonly reason: string } {
  const checked = resolveFixtureManifest(goal, cmdBaseCommit, cfg, baseKind);
  if (!checked.ok) {
    return { ok: false, reason: checked.reason };
  }
  if (!goal.target.scenario) {
    return { ok: false, reason: "unknown_scenario" };
  }
  const globsRes = extractManifestTestGlobs(checked.manifestText, goal.target.scenario);
  if (!globsRes.ok) {
    return { ok: false, reason: globsRes.reason };
  }
  return {
    ok: true,
    lockEntry: checked.lockEntry,
    manifestBytes: checked.manifestBytes,
    scenario: goal.target.scenario,
    commandId: goal.acceptance.command_id,
    argvSha256: goal.acceptance.argv_sha256,
    ...(globsRes.testGlobs !== undefined ? { testGlobs: globsRes.testGlobs } : {}),
  };
}

export function createDefaultManifestTrustVerifier(
  cfg: FixtureTrustConfig,
): (goal: GoalSnapshot, baseCommit: string, baseKind?: BaseCommitKind) => Promise<TrustCheckResult> {
  return async (goal, baseCommit, baseKind) => {
    const manifestCheck = resolveFixtureManifest(goal, baseCommit, cfg, baseKind ?? "fixture");
    if (!manifestCheck.ok) {
      return { ok: false, reason: manifestCheck.reason };
    }
    return { ok: true };
  };
}

export function createDefaultTrustVerifier(
  cfg: FixtureTrustConfig,
): (
  goal: GoalSnapshot,
  baseCommit: string,
  treeDir?: string,
  baseKind?: BaseCommitKind,
) => Promise<TrustCheckResult> {
  return async (goal, baseCommit, treeDir, baseKind) => {
    const manifestCheck = resolveFixtureManifest(goal, baseCommit, cfg, baseKind ?? "fixture");
    if (!manifestCheck.ok) {
      return { ok: false, reason: manifestCheck.reason };
    }
    if (!treeDir) {
      return { ok: false, reason: "missing_work_copy" };
    }
    const scenarioId = goal.target.scenario;
    if (!scenarioId) return { ok: false, reason: "unknown_scenario" };
    const asBase = verifyWorkCopy(manifestCheck.lockEntry, scenarioId, treeDir, "base");
    if (asBase.ok) return { ok: true };
    const asHead = verifyWorkCopy(manifestCheck.lockEntry, scenarioId, treeDir, "head");
    if (asHead.ok) return { ok: true };
    return { ok: false, reason: "tree_mismatch" };
  };
}

export function createDefaultFixtureMockModeResolver(
  cfg: FixtureTrustConfig,
): (goal: GoalSnapshot, cmd: ClaimedCommand<StartWorkerPayload>) => Promise<string | null> {
  return async (goal, cmd) => {
    const baseCommit = cmd.payload.base?.commit ?? goal.target.base_commit;
    const baseKind: BaseCommitKind = cmd.payload.base?.kind ?? "fixture";
    const manifestCheck = resolveFixtureManifest(goal, baseCommit, cfg, baseKind);
    if (!manifestCheck.ok || !goal.target.scenario) return null;
    try {
      const parsed = JSON.parse(manifestCheck.manifestText) as {
        scenarios?: Array<{ id?: string; mock?: string }>;
      };
      const scenario = parsed.scenarios?.find((s) => s.id === goal.target.scenario);
      if (!scenario || typeof scenario.mock !== "string" || !scenario.mock) return null;
      const fact = confinedFileFact(manifestCheck.fixtureDir, scenario.mock);
      if (!fact.isFile || fact.isSymlink || !fact.realpath) {
        return null;
      }
      const read = readRegularFileFdBounded(fact.realpath, MAX_TRUST_FILE_BYTES);
      if (!read.ok) return null;
      const raw = Buffer.from(read.bytes).toString("utf8").trim();
      if (!raw) return null;
      if (raw.startsWith("{")) {
        const obj = JSON.parse(raw) as { mode?: unknown };
        return typeof obj.mode === "string" ? obj.mode : null;
      }
      return raw.split(/\r?\n/)[0]?.trim() ?? null;
    } catch {
      return null;
    }
  };
}
