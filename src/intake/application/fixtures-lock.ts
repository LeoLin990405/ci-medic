// Static fixture validation, lock verification, and deterministic static lock generation (C7-FIX-01).
// NOTE: Write-mode command execution (APPROVED-COMMANDS.json) and --check execution of acceptance commands
// on trusted_trees are HELD per Q-C7-D-14 and Q-C7-D-15 (r4b Auditors #1/#2).
// All pure static verification (manifest schema, script/mock schemas, git-alias, symlinks, limits_override,
// manifest_sha256, base_commit, base_tree, and applyFixturePatches trusted_trees) runs with 0 fixture code exec.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validator } from "../../shared-kernel/index.js";
import { applyFixturePatchesForStaticLock } from "./apply-patches.js";
import {
  assertNoSymlinkInPath,
  assertNoUntrustedSymlinkInAncestors,
  ensureDirectoryPathSegmentsVerified,
  readRegularFileNoFollow,
  resolveCanonicalTrustedGit,
  scanSourceTreeSafety,
} from "./git-safety.js";
import { publishUtf8ViaPinnedCwd } from "./pinned-cwd-publish.js";
import { buildFixtureGitEnv, copyRegularTree } from "./reset-fixture.js";

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

// C3/C6 default upper bounds for non-R52 limits_override keys.
// R52 (`guard_output_bytes_max`) is held under H-18 / Q-C7-D-17 and is NOT hardcoded here.
const LIMITS_OVERRIDE_MAX: Readonly<Record<string, number>> = {
  worker_timeout_ms: 600_000,
  guard_repeat_tool_n: 8,
  guard_silent_s: 120,
  guard_no_progress_turns: 5,
};

function loadAuthoritativeMockModes(repoRoot: string): ReadonlySet<string> {
  const candidates = [
    join(repoRoot, "contracts/enums.schema.json"),
    join(DEFAULT_REPO_ROOT, "contracts/enums.schema.json"),
  ];
  for (const p of candidates) {
    if (!existsSync(p)) continue;
    const parsed = JSON.parse(readFileSync(p, "utf8")) as {
      $defs?: { mock_mode?: { enum?: unknown } };
    };
    const list = parsed.$defs?.mock_mode?.enum;
    if (Array.isArray(list) && list.every((x) => typeof x === "string")) {
      return new Set(list as string[]);
    }
  }
  throw new Error("missing authoritative contracts/enums.schema.json#/$defs/mock_mode");
}

import {
  validateTrustedLockDocument,
  ZERO_EXPECTED_SHA256,
  type TrustedLockExpectedEntry,
  type TrustedLockFile,
  type TrustedLockFixture,
  type TrustedLockScenario,
  type ValidateTrustedLockOptions,
  type ValidateTrustedLockResult,
} from "./trusted-lock-schema.js";

export {
  validateTrustedLockDocument,
  type TrustedLockExpectedEntry,
  type TrustedLockFile,
  type TrustedLockFixture,
  type TrustedLockScenario,
  type ValidateTrustedLockOptions,
  type ValidateTrustedLockResult,
};

export interface CheckFixturesLockResult {
  readonly ok: boolean;
  readonly errors: string[];
  readonly scenarioCount: number;
  readonly trustedTreesByScenario: Record<string, string[]>;
  readonly heldEmptyExpected: boolean;
  readonly heldScenarios: readonly string[];
}

const STEP_DIFF_RE = /^step-([1-9][0-9]*)\.diff$/;

function buildExpectedForTrees(
  baseTree: string,
  trustedTrees: readonly string[],
  prevExpected?: Record<string, TrustedLockExpectedEntry>,
): Record<string, TrustedLockExpectedEntry> {
  if (!prevExpected || typeof prevExpected !== "object" || Array.isArray(prevExpected)) {
    return {};
  }
  const allTrees = [baseTree, ...trustedTrees];
  const out: Record<string, TrustedLockExpectedEntry> = {};
  for (const tree of allTrees) {
    const prev = prevExpected[tree];
    if (
      prev &&
      typeof prev.ids_sha256 === "string" &&
      /^[0-9a-f]{64}$/.test(prev.ids_sha256) &&
      prev.ids_sha256 !== ZERO_EXPECTED_SHA256 &&
      typeof prev.all_ok === "boolean"
    ) {
      out[tree] = prev;
    } else {
      // Never emit partial or fabricated all-zero expected entries while R48 write-mode is held.
      return {};
    }
  }
  return out;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function listScenarioStepDiffs(fixtureDir: string, scenarioId: string): string[] {
  const scDir = join(fixtureDir, "scenarios", scenarioId);
  if (!existsSync(scDir)) return [];
  const entries = readdirSync(scDir)
    .filter((n) => STEP_DIFF_RE.test(n))
    .sort((a, b) => Number(STEP_DIFF_RE.exec(a)![1]) - Number(STEP_DIFF_RE.exec(b)![1]));
  return entries.map((n) => `scenarios/${scenarioId}/${n}`);
}

function computeScenarioStaticHashes(
  fixtureDir: string,
  scenarioId: string,
  pathEnv: string,
  gitBin: string,
  baseOnlyCache: Map<string, { readonly base_commit: string; readonly base_tree: string }>,
  expectedLockBaseTree?: string,
  explicitTestGitBin?: string,
): { base_commit: string; base_tree: string; trusted_trees: string[]; patchError?: string } {
  const baseSrc = join(fixtureDir, "base-tree");
  const overlaySrc = join(fixtureDir, "scenarios", scenarioId, "overlay");
  const hasOverlay = existsSync(overlaySrc);
  const diffs = listScenarioStepDiffs(fixtureDir, scenarioId);

  let base_commit: string;
  let base_tree: string;

  const cachedBase = !hasOverlay ? baseOnlyCache.get(fixtureDir) : undefined;
  if (cachedBase !== undefined) {
    base_commit = cachedBase.base_commit;
    base_tree = cachedBase.base_tree;
  } else {
    const workParent = mkdtempSync(join(tmpdir(), "cimedic-lock-calc-"));
    const gitWork = join(workParent, "git-work");
    const isolatedHome = join(workParent, "home");
    try {
      copyRegularTree(baseSrc, gitWork);
      if (hasOverlay) {
        copyRegularTree(overlaySrc, gitWork);
      }

      const env = buildFixtureGitEnv(isolatedHome, pathEnv);
      const git = (args: string[]) => {
        const r = spawnSync(gitBin, ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
          cwd: gitWork,
          env,
          encoding: "utf8",
        });
        if (r.status !== 0) {
          throw new Error(`git ${args[0]} failed: ${r.stderr.trim()}`);
        }
        return r.stdout.trim();
      };

      git(["init", "--quiet", "-b", "main"]);
      git(["add", "-A", "-f", "."]);
      git(["commit", "--quiet", "-m", "fixture base"]);
      const revOut = git(["rev-parse", "HEAD", "HEAD^{tree}"]).split(/\r?\n/);
      base_commit = (revOut[0] ?? "").trim();
      base_tree = (revOut[1] ?? "").trim();
      if (!hasOverlay) {
        baseOnlyCache.set(fixtureDir, { base_commit, base_tree });
      }
    } finally {
      rmSync(workParent, { recursive: true, force: true });
    }
  }

  // If caller supplied a committed base_tree and it already drifted, skip applying patches
  // so the caller reports `base_tree drift` cleanly instead of patch failure noise.
  if (expectedLockBaseTree !== undefined && base_tree !== expectedLockBaseTree) {
    return { base_commit, base_tree, trusted_trees: [] };
  }

  if (diffs.length === 0) {
    return { base_commit, base_tree, trusted_trees: [] };
  }

  const patchParent = mkdtempSync(join(tmpdir(), "cimedic-lock-patch-"));
  const plainWork = join(patchParent, "plain-work");
  try {
    copyRegularTree(baseSrc, plainWork);
    if (hasOverlay) {
      copyRegularTree(overlaySrc, plainWork);
    }
    const applied = applyFixturePatchesForStaticLock(plainWork, diffs, {
      fixturesRoot: dirname(fixtureDir),
      patchBaseDir: fixtureDir,
      expectedBaseTree: base_tree,
      ...(explicitTestGitBin !== undefined ? { gitBin: explicitTestGitBin } : {}),
    });
    return { base_commit, base_tree, trusted_trees: applied.map((a) => a.tree) };
  } catch (err) {
    return {
      base_commit,
      base_tree,
      trusted_trees: [],
      patchError: err instanceof Error ? err.message : String(err),
    };
  } finally {
    rmSync(patchParent, { recursive: true, force: true });
  }
}

interface ParsedManifest {
  name: string;
  scenarios: Array<{
    id: string;
    base_commit: string;
    script: string;
    mock: string;
    limits_override?: Record<string, unknown>;
  }>;
}

function discoverFixtureDirs(fixturesRoot: string): string[] {
  if (!existsSync(fixturesRoot)) return [];
  return readdirSync(fixturesRoot)
    .filter((name) => {
      const abs = join(fixturesRoot, name);
      try {
        return lstatSync(abs).isDirectory() && existsSync(join(abs, "cimedic.json"));
      } catch {
        return false;
      }
    })
    .sort();
}

function validateLimitsOverride(
  fixtureName: string,
  scenarioId: string,
  override: Record<string, unknown> | undefined,
  errors: string[],
): void {
  if (!override) return;
  for (const [key, val] of Object.entries(override)) {
    const cap = LIMITS_OVERRIDE_MAX[key];
    if (cap === undefined) {
      errors.push(`limits_override not allowed: ${fixtureName}/${scenarioId}.${key}`);
      continue;
    }
    const minVal = key === "guard_output_bytes_max" ? 1024 : 1;
    if (typeof val !== "number" || !Number.isInteger(val) || val < minVal || val > cap) {
      errors.push(`limits_override not allowed: ${fixtureName}/${scenarioId}.${key}=${String(val)} (max ${cap})`);
    }
  }
}

function validateMockJson(
  fixtureName: string,
  scenarioId: string,
  mockAbs: string,
  allowedMockModes: ReadonlySet<string>,
  errors: string[],
): void {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(mockAbs, "utf8")) as unknown;
  } catch {
    errors.push(`invalid mock json: ${fixtureName}/${scenarioId}`);
    return;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    errors.push(`invalid mock json: ${fixtureName}/${scenarioId}`);
    return;
  }
  const rec = raw as Record<string, unknown>;
  const mode = rec["mode"];
  if (typeof mode !== "string" || !allowedMockModes.has(mode)) {
    errors.push(`invalid mock mode: ${fixtureName}/${scenarioId} (${String(mode)})`);
  }
  if (rec["patch"] !== undefined && typeof rec["patch"] !== "string") {
    errors.push(`invalid mock patch path: ${fixtureName}/${scenarioId}`);
  }
}

interface PreValidatedFixture {
  readonly dirName: string;
  readonly fixtureDir: string;
  readonly manifest: ParsedManifest;
  readonly manifestSha256: string;
}

/**
 * Validates fixture trees, manifests, limits_override, scripts, mocks, and (when `committedLock` is
 * supplied) all structural & manifest_sha256 lock invariants BEFORE spawning any `git` process (R9-02 / A2 #2).
 */
function preValidateFixturesBeforeGit(opts: {
  readonly repoRoot: string;
  readonly fixturesRoot: string;
  readonly committedLock?: TrustedLockFile;
}): {
  readonly fixtures: PreValidatedFixture[];
  readonly errors: string[];
  readonly scenarioCount: number;
} {
  const manifestValidator = validator("fixture-manifest.v1.schema.json");
  const scriptValidator = validator("testing/script.v1.schema.json");
  const allowedMockModes = loadAuthoritativeMockModes(opts.repoRoot);

  const errors: string[] = [];
  const fixtures: PreValidatedFixture[] = [];
  let scenarioCount = 0;

  for (const dirName of discoverFixtureDirs(opts.fixturesRoot)) {
    const fixtureDir = join(opts.fixturesRoot, dirName);
    try {
      scanSourceTreeSafety(fixtureDir, dirName);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
      continue;
    }

    const manifestPath = join(fixtureDir, "cimedic.json");
    const manifestBytes = readFileSync(manifestPath);
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(manifestBytes.toString("utf8")) as unknown;
    } catch {
      errors.push(`invalid fixture manifest: ${dirName}`);
      continue;
    }

    // Check limits_override explicitly BEFORE schema validation so disallowed keys/values report the exact spec error.
    if (parsedRaw && typeof parsedRaw === "object" && !Array.isArray(parsedRaw)) {
      const maybeScenarios = (parsedRaw as { scenarios?: unknown }).scenarios;
      if (Array.isArray(maybeScenarios)) {
        for (const sc of maybeScenarios) {
          if (sc && typeof sc === "object" && !Array.isArray(sc)) {
            const scRec = sc as { id?: unknown; limits_override?: Record<string, unknown> };
            validateLimitsOverride(dirName, String(scRec.id ?? "?"), scRec.limits_override, errors);
          }
        }
      }
    }

    const mv = manifestValidator(parsedRaw);
    if (!mv.ok) {
      for (const e of mv.errors) {
        errors.push(`invalid fixture manifest: ${dirName} ${e.path} (${e.code})`);
      }
      continue;
    }

    const manifest = parsedRaw as ParsedManifest;
    const manifestSha256 = sha256Hex(manifestBytes.toString("utf8"));

    for (const sc of manifest.scenarios) {
      scenarioCount += 1;
      const scriptAbs = join(fixtureDir, sc.script);
      const mockAbs = join(fixtureDir, sc.mock);
      if (!existsSync(scriptAbs)) {
        errors.push(`missing script: ${dirName}/${sc.id}`);
      } else {
        try {
          const scriptJson = JSON.parse(readFileSync(scriptAbs, "utf8")) as unknown;
          const sv = scriptValidator(scriptJson);
          if (!sv.ok) {
            errors.push(`invalid script: ${dirName}/${sc.id} ${sv.errors[0]?.path ?? ""}`);
          }
        } catch {
          errors.push(`invalid script json: ${dirName}/${sc.id}`);
        }
      }
      if (!existsSync(mockAbs)) {
        errors.push(`missing mock: ${dirName}/${sc.id}`);
      } else {
        validateMockJson(dirName, sc.id, mockAbs, allowedMockModes, errors);
      }
      const ignoreScriptAbs = join(fixtureDir, "scenarios", sc.id, "script-ignore.json");
      if (existsSync(ignoreScriptAbs)) {
        try {
          const ignoreJson = JSON.parse(readFileSync(ignoreScriptAbs, "utf8")) as unknown;
          const igv = scriptValidator(ignoreJson);
          if (!igv.ok) {
            errors.push(`invalid script-ignore: ${dirName}/${sc.id} ${igv.errors[0]?.path ?? ""}`);
          }
        } catch {
          errors.push(`invalid script-ignore json: ${dirName}/${sc.id}`);
        }
      }
    }

    fixtures.push({
      dirName,
      fixtureDir,
      manifest,
      manifestSha256,
    });
  }

  if (opts.committedLock !== undefined) {
    const expectedFixtureNames = new Set(fixtures.map((f) => f.manifest.name));
    const seenLockFixtures = new Set<string>();
    for (const lockFx of opts.committedLock.entries) {
      if (seenLockFixtures.has(lockFx.name)) {
        errors.push(`duplicate fixture in lock: ${lockFx.name}`);
      }
      seenLockFixtures.add(lockFx.name);
      if (!expectedFixtureNames.has(lockFx.name)) {
        errors.push(`extra fixture in lock: ${lockFx.name}`);
      }
    }

    for (const fx of fixtures) {
      const lockFx = opts.committedLock.entries.find((f) => f.name === fx.manifest.name);
      if (!lockFx) {
        errors.push(`missing lock entry: ${fx.manifest.name}`);
        continue;
      }
      if (lockFx.manifest_sha256 !== fx.manifestSha256) {
        errors.push(`manifest_sha256 drift: ${fx.manifest.name}`);
      }
      const expectedScenarioIds = new Set(fx.manifest.scenarios.map((s) => s.id));
      const seenLockScenarios = new Set<string>();
      for (const lockSc of lockFx.scenarios ?? []) {
        if (seenLockScenarios.has(lockSc.id)) {
          errors.push(`duplicate scenario in lock: ${fx.manifest.name}/${lockSc.id}`);
        }
        seenLockScenarios.add(lockSc.id);
        if (!expectedScenarioIds.has(lockSc.id)) {
          errors.push(`extra scenario in lock: ${fx.manifest.name}/${lockSc.id}`);
        }
      }
      for (const sc of fx.manifest.scenarios) {
        const lockSc = lockFx.scenarios?.find((s) => s.id === sc.id);
        if (!lockSc) {
          errors.push(`missing scenario in lock: ${fx.manifest.name}/${sc.id}`);
          continue;
        }
        if (lockSc.base_commit !== sc.base_commit) {
          errors.push(`base_commit drift: ${fx.manifest.name}/${sc.id}`);
        }
      }
    }
  }

  return { fixtures, errors, scenarioCount };
}

export function computeAllFixturesStatic(opts: {
  readonly repoRoot: string;
  readonly fixturesRoot?: string;
  /** Deprecated: caller PATH is ignored in favor of canonical system git (R9-02 / A2 #2). */
  readonly pathEnv?: string;
  /** Test-only explicit git binary override (honored strictly when NODE_ENV=test). */
  readonly gitBin?: string;
  readonly committedLock?: TrustedLockFile;
}): {
  readonly lock: TrustedLockFile;
  readonly errors: string[];
  readonly scenarioCount: number;
} {
  const fixturesRoot = resolve(opts.fixturesRoot ?? join(opts.repoRoot, "fixtures"));
  const pre = preValidateFixturesBeforeGit({
    repoRoot: opts.repoRoot,
    fixturesRoot,
    ...(opts.committedLock ? { committedLock: opts.committedLock } : {}),
  });
  if (pre.errors.length > 0) {
    return {
      lock: { entries: [] },
      errors: pre.errors,
      scenarioCount: pre.scenarioCount,
    };
  }

  const { gitBin, trustedGitDir: pathEnv } = resolveCanonicalTrustedGit(
    [fixturesRoot, resolve(opts.repoRoot)],
    opts.gitBin,
  );
  const baseOnlyCache = new Map<string, { readonly base_commit: string; readonly base_tree: string }>();
  const errors: string[] = [];
  const lockFixtures: TrustedLockFixture[] = [];

  for (const fx of pre.fixtures) {
    const lockScenarios: TrustedLockScenario[] = [];
    for (const sc of fx.manifest.scenarios) {
      try {
        const committedBaseTree = opts.committedLock?.entries
          ?.find((f) => f.name === fx.manifest.name)
          ?.scenarios?.find((s) => s.id === sc.id)?.base_tree;
        const computed = computeScenarioStaticHashes(
          fx.fixtureDir,
          sc.id,
          pathEnv,
          gitBin,
          baseOnlyCache,
          committedBaseTree,
          opts.gitBin,
        );
        if (computed.patchError) {
          errors.push(`trusted_trees drift: ${fx.dirName}/${sc.id} (${computed.patchError})`);
        }
        lockScenarios.push({
          id: sc.id,
          base_commit: computed.base_commit,
          base_tree: computed.base_tree,
          trusted_trees: computed.trusted_trees,
          expected: buildExpectedForTrees(computed.base_tree, computed.trusted_trees),
        });
      } catch (err) {
        errors.push(`compute failed for ${fx.dirName}/${sc.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    lockFixtures.push({
      name: fx.manifest.name,
      manifest_sha256: fx.manifestSha256,
      scenarios: lockScenarios,
    });
  }

  return {
    lock: { entries: lockFixtures },
    errors,
    scenarioCount: pre.scenarioCount,
  };
}

/**
 * Pure static `--check` of `fixtures/TRUSTED.lock` (ZERO fixture code execution).
 * Validates strictly against C1 `contracts/trusted-lock.v1.schema.json` and rejects any lock,
 * schema, symlink, git-alias, limits_override, or manifest_sha256 drift BEFORE spawning `git` (R9-02 / A2 #2).
 */
export function checkFixturesLock(opts: {
  readonly repoRoot: string;
  readonly fixturesRoot?: string;
  /** Deprecated: caller PATH is ignored in favor of canonical system git (R9-02 / A2 #2). */
  readonly pathEnv?: string;
  /** Test-only explicit git binary override (honored strictly when NODE_ENV=test). */
  readonly gitBin?: string;
}): CheckFixturesLockResult {
  const fixturesRoot = resolve(opts.fixturesRoot ?? join(opts.repoRoot, "fixtures"));
  const lockPath = join(fixturesRoot, "TRUSTED.lock");

  let committed: TrustedLockFile | undefined;
  let schemaErrors: string[] = [];
  let heldEmptyExpected = false;
  let heldScenarios: readonly string[] = [];
  const lockRead = readRegularFileNoFollow(lockPath, 4 * 1024 * 1024, fixturesRoot);
  if (!lockRead.ok) {
    return {
      ok: false,
      errors: [
        lockRead.code === "enoent"
          ? "missing fixtures/TRUSTED.lock"
          : lockRead.code === "symlink"
            ? "symlink not allowed: fixtures/TRUSTED.lock"
            : "invalid fixtures/TRUSTED.lock",
      ],
      scenarioCount: 0,
      trustedTreesByScenario: {},
      heldEmptyExpected: false,
      heldScenarios: [],
    };
  }
  try {
    const parsed = JSON.parse(lockRead.bytes.toString("utf8")) as unknown;
    // R48-held static tooling explicitly opts into empty expected: {} and reports held status visibly (R5-06 / A1 C4).
    const checked = validateTrustedLockDocument(parsed, { allowHeldEmptyExpected: true });
    if (checked.ok) {
      committed = parsed as TrustedLockFile;
      heldEmptyExpected = checked.heldEmptyExpected;
      heldScenarios = checked.heldScenarios;
    } else {
      schemaErrors = [...checked.errors];
    }
  } catch {
    schemaErrors = ["invalid fixtures/TRUSTED.lock JSON"];
  }

  // Reject invalid/corrupt TRUSTED.lock BEFORE spawning git (0 git executions on drifted/invalid lock, R9-02).
  if (!committed || schemaErrors.length > 0) {
    return {
      ok: false,
      errors: schemaErrors.length > 0 ? schemaErrors : ["invalid fixtures/TRUSTED.lock"],
      scenarioCount: 0,
      trustedTreesByScenario: {},
      heldEmptyExpected,
      heldScenarios,
    };
  }

  const { lock: computed, errors, scenarioCount } = computeAllFixturesStatic({
    ...opts,
    committedLock: committed,
  });

  const trustedTreesByScenario: Record<string, string[]> = {};
  for (const fx of computed.entries) {
    for (const sc of fx.scenarios) {
      trustedTreesByScenario[`${fx.name}/${sc.id}`] = [...sc.trusted_trees];
    }
  }

  if (errors.length > 0) {
    return {
      ok: false,
      errors: [...errors],
      scenarioCount,
      trustedTreesByScenario,
      heldEmptyExpected,
      heldScenarios,
    };
  }

  if (!existsSync(lockPath)) {
    return {
      ok: false,
      errors: ["missing fixtures/TRUSTED.lock"],
      scenarioCount,
      trustedTreesByScenario,
      heldEmptyExpected,
      heldScenarios,
    };
  }

  if (!committed || schemaErrors.length > 0) {
    return {
      ok: false,
      errors: schemaErrors.length > 0 ? schemaErrors : ["invalid fixtures/TRUSTED.lock"],
      scenarioCount,
      trustedTreesByScenario,
      heldEmptyExpected,
      heldScenarios,
    };
  }

  const driftErrors: string[] = [];
  const expectedFixtureNames = new Set(computed.entries.map((f) => f.name));
  const seenLockFixtures = new Set<string>();
  for (const lockFx of committed.entries) {
    if (seenLockFixtures.has(lockFx.name)) {
      driftErrors.push(`duplicate fixture in lock: ${lockFx.name}`);
    }
    seenLockFixtures.add(lockFx.name);
    if (!expectedFixtureNames.has(lockFx.name)) {
      driftErrors.push(`extra fixture in lock: ${lockFx.name}`);
    }
  }

  for (const compFx of computed.entries) {
    const lockFx = committed.entries.find((f) => f.name === compFx.name);
    if (!lockFx) {
      driftErrors.push(`missing lock entry: ${compFx.name}`);
      continue;
    }
    if (lockFx.manifest_sha256 !== compFx.manifest_sha256) {
      driftErrors.push(`manifest_sha256 drift: ${compFx.name}`);
    }
    const expectedScenarioIds = new Set(compFx.scenarios.map((s) => s.id));
    const seenLockScenarios = new Set<string>();
    for (const lockSc of lockFx.scenarios ?? []) {
      if (seenLockScenarios.has(lockSc.id)) {
        driftErrors.push(`duplicate scenario in lock: ${compFx.name}/${lockSc.id}`);
      }
      seenLockScenarios.add(lockSc.id);
      if (!expectedScenarioIds.has(lockSc.id)) {
        driftErrors.push(`extra scenario in lock: ${compFx.name}/${lockSc.id}`);
      }
    }
    for (const compSc of compFx.scenarios) {
      const lockSc = lockFx.scenarios?.find((s) => s.id === compSc.id);
      if (!lockSc) {
        driftErrors.push(`missing scenario in lock: ${compFx.name}/${compSc.id}`);
        continue;
      }
      if (lockSc.base_tree !== compSc.base_tree) {
        driftErrors.push(`base_tree drift: ${compFx.name}/${compSc.id}`);
      }
      if (lockSc.base_commit !== compSc.base_commit) {
        driftErrors.push(`base_commit drift: ${compFx.name}/${compSc.id}`);
      }
      if (JSON.stringify(lockSc.trusted_trees) !== JSON.stringify(compSc.trusted_trees)) {
        driftErrors.push(`trusted_trees drift: ${compFx.name}/${compSc.id}`);
      }
    }
  }

  const allErrors = [...errors, ...driftErrors];
  return {
    ok: allErrors.length === 0,
    errors: allErrors,
    scenarioCount,
    trustedTreesByScenario,
    heldEmptyExpected,
    heldScenarios,
  };
}

let candidateTmpSeq = 0;

function pickSafeAncestorAnchor(absTarget: string, anchors: readonly string[]): string {
  const expanded: string[] = [];
  for (const a of anchors) {
    expanded.push(resolve(a));
    try {
      expanded.push(realpathSync(a));
    } catch {
      // ignore
    }
  }
  let best = dirname(absTarget);
  let bestLen = -1;
  for (const c of expanded) {
    if ((absTarget === c || absTarget.startsWith(`${c}/`)) && c.length > bestLen) {
      best = c;
      bestLen = c.length;
    }
  }
  return best;
}

/**
 * Verifies that `targetOutPath` has no symlink ancestors, is not itself a symlink/special file,
 * and neither resolves to nor shares `(dev, ino)` with the runtime `fixtures/TRUSTED.lock` (A1-#1 / A2-#1).
 */
function assertNotRuntimeLockOrSymlink(
  targetOutPath: string,
  runtimeLockPath: string,
  repoRoot: string,
  fixturesRoot: string,
): { readonly parentDir: string } {
  const absOut = resolve(targetOutPath);
  const absRuntime = resolve(runtimeLockPath);
  const parentDir = dirname(absOut);

  // R23-02: full ancestor chain from `/` — never rely on dirname-only anchor when outside known roots.
  assertNoUntrustedSymlinkInAncestors(absOut);
  const anchor = pickSafeAncestorAnchor(absOut, [fixturesRoot, repoRoot, tmpdir()]);
  assertNoSymlinkInPath(absOut, anchor);

  // 2. Also explicitly inspect parentDir and targetOutPath directly via lstatSync
  try {
    const pSt = lstatSync(parentDir);
    if (pSt.isSymbolicLink()) {
      throw new Error(`refused: candidate lock parent directory is a symlink: ${parentDir}`);
    }
    if (!pSt.isDirectory()) {
      throw new Error(`refused: candidate lock parent path is not a directory: ${parentDir}`);
    }
  } catch (err) {
    if ((err as { code?: string }).code !== "ENOENT") {
      throw err;
    }
  }

  let targetSt: ReturnType<typeof lstatSync> | null = null;
  try {
    targetSt = lstatSync(absOut);
    if (targetSt.isSymbolicLink()) {
      throw new Error(`refused: candidate lock output must not be a symlink: ${absOut}`);
    }
    if (!targetSt.isFile()) {
      throw new Error(`refused: candidate lock output must be a regular file: ${absOut}`);
    }
  } catch (err) {
    if ((err as { code?: string }).code !== "ENOENT") {
      throw err;
    }
  }

  // 3. Compare canonical paths: realpath(parentDir) + basename vs canonical runtime TRUSTED.lock
  let canonicalRuntime = absRuntime;
  try {
    canonicalRuntime = join(realpathSync(dirname(absRuntime)), basename(absRuntime));
  } catch {
    // ignore if fixturesRoot doesn't exist yet
  }
  if (absOut === absRuntime || absOut === canonicalRuntime) {
    throw new Error("refused: candidate lock cannot overwrite runtime fixtures/TRUSTED.lock");
  }
  if (existsSync(parentDir)) {
    const canonicalOut = join(realpathSync(parentDir), basename(absOut));
    if (canonicalOut === absRuntime || canonicalOut === canonicalRuntime) {
      throw new Error("refused: candidate lock alias resolves to runtime fixtures/TRUSTED.lock");
    }
  }

  // 4. Compare (dev, ino) when both files exist to defeat hardlink aliases
  if (targetSt !== null) {
    try {
      const runtimeSt = lstatSync(absRuntime) as unknown as { dev?: number; ino?: number };
      const tgt = targetSt as unknown as { dev?: number; ino?: number };
      if (
        typeof tgt.dev === "number" &&
        typeof tgt.ino === "number" &&
        tgt.dev === runtimeSt.dev &&
        tgt.ino === runtimeSt.ino
      ) {
        throw new Error("refused: candidate lock output is a hardlink alias of runtime fixtures/TRUSTED.lock");
      }
    } catch (err) {
      if ((err as { code?: string }).code !== "ENOENT") {
        throw err;
      }
    }
  }

  return { parentDir };
}

function syncManifestFileAtomic(manifestPath: string, content: string): void {
  const absManifest = resolve(manifestPath);
  const parentDir = dirname(absManifest);
  ensureDirectoryPathSegmentsVerified(parentDir);
  assertNoUntrustedSymlinkInAncestors(absManifest);

  const mSt = lstatSync(absManifest) as ReturnType<typeof lstatSync> & { nlink?: number };
  if (mSt.isSymbolicLink() || !mSt.isFile()) {
    throw new Error(`fixture manifest must be a regular file: ${absManifest}`);
  }
  if (typeof mSt.nlink === "number" && mSt.nlink > 1) {
    throw new Error(`hardlinked fixture manifest refused (nlink=${mSt.nlink}): ${absManifest}`);
  }

  candidateTmpSeq += 1;
  const pid = (process as unknown as { pid: number }).pid;
  const tmpLeaf = `cimedic.json.tmp-${pid}-${Date.now()}-${candidateTmpSeq}`;
  publishUtf8ViaPinnedCwd(parentDir, absManifest, tmpLeaf, content, 0o644);
}

function writeCandidateAtomic(
  targetOutPath: string,
  runtimeLockPath: string,
  repoRoot: string,
  fixturesRoot: string,
  content: string,
): void {
  const { parentDir } = assertNotRuntimeLockOrSymlink(targetOutPath, runtimeLockPath, repoRoot, fixturesRoot);
  ensureDirectoryPathSegmentsVerified(parentDir);
  assertNotRuntimeLockOrSymlink(targetOutPath, runtimeLockPath, repoRoot, fixturesRoot);

  candidateTmpSeq += 1;
  const pid = (process as unknown as { pid: number }).pid;
  const tmpLeaf = `.trusted-lock-cand-${pid}-${Date.now()}-${candidateTmpSeq}.tmp`;
  const absOut = resolve(targetOutPath);
  publishUtf8ViaPinnedCwd(parentDir, absOut, tmpLeaf, content, 0o644);
}

/**
 * Generates deterministic static candidate lock output in C1 `trusted-lock.v1.schema.json` format
 * without executing any fixture acceptance command (write-mode execution held per Q-C7-D-14).
 * Writes strictly to `fixtures/TRUSTED.lock.candidate` (or explicit non-runtime-lock `outPath`)
 * using anti-symlink + canonical/inode alias checks + O_CREAT|O_EXCL|O_NOFOLLOW + fsync + atomic rename (A1-#1/A2-#1).
 * Preserves any existing schema-valid scenario `expected` fields recorded in TRUSTED.lock.
 */
export function writeStaticFixturesLock(opts: {
  readonly repoRoot: string;
  readonly fixturesRoot?: string;
  readonly outPath?: string;
  readonly pathEnv?: string;
  readonly syncManifestBaseCommits?: boolean;
}): TrustedLockFile {
  const repoRoot = resolve(opts.repoRoot);
  const fixturesRoot = resolve(opts.fixturesRoot ?? join(repoRoot, "fixtures"));
  const lockPath = join(fixturesRoot, "TRUSTED.lock");
  const targetOutPath = resolve(opts.outPath ?? join(fixturesRoot, "TRUSTED.lock.candidate"));

  // Enforce runtime-lock isolation BEFORE computing or writing anything!
  assertNotRuntimeLockOrSymlink(targetOutPath, lockPath, repoRoot, fixturesRoot);

  let existingLock: TrustedLockFile | undefined;
  const lockRead = readRegularFileNoFollow(lockPath, 4 * 1024 * 1024, fixturesRoot);
  if (lockRead.ok) {
    try {
      const parsed = JSON.parse(lockRead.bytes.toString("utf8")) as unknown;
      if (validateTrustedLockDocument(parsed, { allowHeldEmptyExpected: true }).ok) {
        existingLock = parsed as TrustedLockFile;
      }
    } catch {
      existingLock = undefined;
    }
  } else if (lockRead.code !== "enoent") {
    throw new Error(
      lockRead.code === "symlink" ? "symlink not allowed: fixtures/TRUSTED.lock" : "invalid fixtures/TRUSTED.lock",
    );
  }

  const firstPass = computeAllFixturesStatic(opts);
  if (firstPass.errors.length > 0) {
    throw new Error(firstPass.errors.join("\n"));
  }

  let finalPass = firstPass;
  if (opts.syncManifestBaseCommits) {
    for (const fx of firstPass.lock.entries) {
      const mPath = join(fixturesRoot, fx.name, "cimedic.json");
      const mSt = lstatSync(mPath) as ReturnType<typeof lstatSync> & { nlink?: number };
      if (mSt.isSymbolicLink() || !mSt.isFile()) {
        throw new Error(`fixture manifest must be a regular file: ${mPath}`);
      }
      if (typeof mSt.nlink === "number" && mSt.nlink > 1) {
        throw new Error(`hardlinked fixture manifest refused (nlink=${mSt.nlink}): ${mPath}`);
      }
      const mObj = JSON.parse(readFileSync(mPath, "utf8")) as {
        scenarios: Array<{ id: string; base_commit: string }>;
      };
      for (const sc of mObj.scenarios) {
        const comp = fx.scenarios.find((c) => c.id === sc.id);
        if (comp) sc.base_commit = comp.base_commit;
      }
      syncManifestFileAtomic(mPath, `${JSON.stringify(mObj, null, 2)}\n`);
    }
    finalPass = computeAllFixturesStatic(opts);
    if (finalPass.errors.length > 0) {
      throw new Error(finalPass.errors.join("\n"));
    }
  }

  const mergedLock: TrustedLockFile = {
    entries: finalPass.lock.entries.map((fx) => {
      const prevFx = existingLock?.entries?.find((f) => f.name === fx.name);
      return {
        ...fx,
        scenarios: fx.scenarios.map((sc) => {
          const prevSc = prevFx?.scenarios?.find((s) => s.id === sc.id);
          return {
            ...sc,
            expected: buildExpectedForTrees(sc.base_tree, sc.trusted_trees, prevSc?.expected),
          };
        }),
      };
    }),
  };

  const schemaCheck = validateTrustedLockDocument(mergedLock, { allowHeldEmptyExpected: true });
  if (!schemaCheck.ok) {
    throw new Error(
      `candidate lock failed C1 trusted-lock.v1.schema.json validation: ${schemaCheck.errors.join(", ")}`,
    );
  }

  writeCandidateAtomic(targetOutPath, lockPath, repoRoot, fixturesRoot, `${JSON.stringify(mergedLock, null, 2)}\n`);
  return mergedLock;
}
