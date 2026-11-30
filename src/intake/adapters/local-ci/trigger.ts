// local-ci trigger pipeline (C7-INT-01..06, INV-INT-1..3, R44/R44a/R44b).
// NOTE: C7-INT-02 step 7 lifecycle/precheck-*.jsonl writer is HELD per Q-C7-D-16 / S5 (C6 kind enum seam).
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { ulid } from "ulid";
import { parse as parseYaml } from "yaml";
import {
  redact,
  redactThenTruncate,
  requestHash,
  resolveTrustedTarget,
  snapshotWorkCopy,
  validator,
  verifyWorkCopy,
} from "../../../shared-kernel/index.js";
import { validateTrustedLockDocument, type TrustedLockFile, type TrustedLockFixture } from "../../application/fixtures-lock.js";
import {
  assertNoSymlinkInPath,
  assertNoUntrustedSymlinkInAncestors,
  ensureDirectoryPathSegmentsVerified,
  buildTrustedTargetPathEnv,
  readRegularFileNoFollow,
  removeReadOnlyTree,
  resolveTrustedSystemGitDir,
  withTrustedWorkcopyEnv,
} from "../../application/git-safety.js";
import { writeUtf8BufferFully } from "../../application/utf8-fsync-write.js";
import { publishUtf8ViaPinnedCwd } from "../../application/pinned-cwd-publish.js";
import { copyRegularTree, resetFixture } from "../../application/reset-fixture.js";
import { requiredSandbox } from "../../application/sandbox-policy.js";
import type { CommandRunner } from "../../ports/command-runner.js";
import {
  CommandRunnerFactory,
  ensureAnchoredSafeStateDir,
  reconcilePendingPrecheckCleanups,
  type ReconcilePrecheckCleanupOps,
} from "./command-runner-factory.js";

const MAX_LOG_BYTES = 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_OBJECTIVE_BYTES = 4000;
const DEFAULT_TIMEOUT_MS = 300_000;
const TAP_FAIL_RE = /^#\s+fail\s+(\d+)\s*$/gm;
const SINGLE_SEGMENT_NAME_RE = /^[a-z0-9-]{1,64}$/;
// R25-05 (A1 #5 / A2 Imp #2): strict Crockford ULID Goal ID grammar for submitted-goal stdout guarding.
const GOAL_ID_RE = /^g_[0-9A-HJKMNP-TV-Z]{26}$/;
let tempFileCounter = 0;

export interface LocalCiSubmitResult {
  readonly created: boolean;
  readonly goalId: string;
}

export interface LocalCiResolvedConfig {
  readonly sandboxContainer: boolean;
  readonly allowUnconfined: boolean;
  readonly fixturesRoot?: string;
  readonly dataDir?: string;
  readonly testTriggerTimeoutS?: number;
}

export interface RunLocalCiOptions {
  readonly repoRoot: string;
  readonly env: Record<string, string | undefined>;
  readonly cwd: string;
  readonly resolvedConfig?: LocalCiResolvedConfig;
  readonly knownSecrets?: readonly string[];
  readonly runner?: CommandRunner;
  readonly signal?: AbortSignal;
  readonly submitGoal: (
    idempotencyKey: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<LocalCiSubmitResult>;
  readonly onGoalSubmitted?: (
    goalId: string,
    created: boolean,
    waitOpts?: { timeoutSec: number },
    signal?: AbortSignal,
  ) => Promise<number> | number;
  readonly stdout: (chunk: string) => void;
  readonly stderr: (chunk: string) => void;
  /** Test hooks for C7-INT-01a / C7-INT-02a verification. */
  readonly afterResetHook?: (workCopyPath: string) => void;
  readonly beforeLauncherExecHook?: (snapshotDir: string) => void;
  readonly beforePostExecVerifyHook?: (snapshotDir: string) => void;
  readonly mutateResolvedArgvForTest?: (argv: readonly string[]) => string[];
  readonly reconcileOps?: ReconcilePrecheckCleanupOps;
  /** Optional trusted startup toolchain directory for target executable resolution (NEVER caller env.PATH, R9-01). */
  readonly trustedExecDir?: string;
  /** Deprecated opt-in (R7-05 / A1 C6 / A2 #5): full C1 `expected_trees` is now ALWAYS enforced on runtime paths. */
  readonly requireIssuedExpected?: boolean;
}

export interface NormalizedCiLog {
  readonly log: string;
  readonly failCount: number | null;
}

function findInvalidScopeGlobPath(manifest: Record<string, unknown>): string | null {
  const checkArr = (field: string): string | null => {
    const arr = manifest[field];
    if (!Array.isArray(arr)) return null;
    for (let i = 0; i < arr.length; i += 1) {
      const g = arr[i];
      if (typeof g !== "string" || g.startsWith("/") || /(^|\/)\.\.(\/|$)/.test(g)) {
        return `/${field}/${i}`;
      }
    }
    return null;
  };
  return checkArr("allowed_scope") ?? checkArr("test_globs");
}

function sha256hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function knownSecretsFromEnv(
  env: Record<string, string | undefined>,
  injected?: readonly string[],
): string[] {
  // Complete C1 SecretProvider key set (src/infra/secrets.ts).
  const keys = [
    "DATABASE_URL",
    "MIGRATION_DATABASE_URL",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "CIMEDIC_TOKEN_VIEWER",
    "CIMEDIC_TOKEN_OPERATOR",
    "CIMEDIC_TOKEN_ADMIN",
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (raw: string | undefined) => {
    const v = raw?.trim();
    if (v && v.length > 0 && !seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  };
  if (injected) {
    for (const v of injected) add(v);
  }
  for (const k of keys) {
    add(env[k]);
  }
  return out;
}

/**
 * C7-INT-04 log normalization order (mutation #12):
 * 1. Redact secrets.
 * 2. Keep the LAST 1 MiB (by UTF-8 bytes) prefixed with `…[truncated N bytes]\n` when exceeded.
 * 3. Extract `# fail <n>` ONLY from that final normalized log.
 */
export function normalizeCiLog(rawOutput: string, knownSecrets: readonly string[] = []): NormalizedCiLog {
  const redacted = redact(rawOutput, [...knownSecrets]).text;
  const fullBuf = Buffer.from(redacted, "utf8");
  let finalLog = redacted;

  if (fullBuf.length > MAX_LOG_BYTES) {
    let startOffset = fullBuf.length - MAX_LOG_BYTES;
    for (let pass = 0; pass < 3; pass += 1) {
      // Advance past UTF-8 continuation bytes so we never slice mid-codepoint.
      let aligned = startOffset;
      while (aligned < fullBuf.length && (fullBuf[aligned]! & 0xc0) === 0x80) {
        aligned += 1;
      }
      const header = `…[truncated ${aligned} bytes]\n`;
      const headerBytes = Buffer.byteLength(header, "utf8");
      const maxTail = MAX_LOG_BYTES - headerBytes;
      const neededStart = fullBuf.length - maxTail;
      if (neededStart <= aligned) {
        finalLog = header + fullBuf.subarray(aligned).toString("utf8");
        break;
      }
      startOffset = neededStart;
      if (pass === 2) {
        let finalAligned = startOffset;
        while (finalAligned < fullBuf.length && (fullBuf[finalAligned]! & 0xc0) === 0x80) {
          finalAligned += 1;
        }
        const finalHeader = `…[truncated ${finalAligned} bytes]\n`;
        finalLog = finalHeader + fullBuf.subarray(finalAligned).toString("utf8");
      }
    }
  }

  let failCount: number | null = null;
  TAP_FAIL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TAP_FAIL_RE.exec(finalLog)) !== null) {
    const parsed = Number(m[1]);
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      failCount = parsed;
    }
  }

  return { log: finalLog, failCount };
}

/**
 * Frozen closed-surface objective template (C7-INT-04).
 */
export function buildFrozenObjective(fixture: string, scenario: string, failCount: number | null): string {
  if (failCount !== null && failCount >= 2) {
    return `Fix ${fixture}/${scenario}: ${failCount} failing tests`;
  }
  if (failCount === 1) {
    return `Fix ${fixture}/${scenario}: 1 failing test`;
  }
  return `Fix ${fixture}/${scenario}: failing tests`;
}

/**
 * Deterministic Idempotency-Key (C7-INT-05):
 * "lci-" + first 40 hex chars of sha256hex(requestHash(body) + "\n" + runLabel).
 */
export function deriveLocalCiIdempotencyKey(body: Record<string, unknown>, runLabel = "default"): string {
  const reqHash = requestHash(body);
  return `lci-${sha256hex(`${reqHash}\n${runLabel}`).slice(0, 40)}`;
}

interface ParsedLocalCiArgs {
  scenario?: string;
  fixture?: string;
  repo?: string;
  runLabel: string;
  evidenceFile?: string;
  objectiveFile?: string;
  workerOutputFile?: string;
  prepareOnly: boolean;
  outFile?: string;
  wait: boolean;
  timeoutSec: number;
}

function parseLocalCiArgs(args: string[]): { ok: true; value: ParsedLocalCiArgs } | { ok: false; error: string } {
  const out: ParsedLocalCiArgs = {
    runLabel: "default",
    prepareOnly: false,
    wait: false,
    timeoutSec: 600,
  };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    const next = (): string | undefined => {
      i += 1;
      return args[i];
    };
    switch (a) {
      case "--scenario": {
        const v = next();
        if (!v) return { ok: false, error: "missing value for --scenario" };
        out.scenario = v;
        break;
      }
      case "--fixture": {
        const v = next();
        if (!v) return { ok: false, error: "missing value for --fixture" };
        if (!SINGLE_SEGMENT_NAME_RE.test(v)) return { ok: false, error: "invalid --fixture" };
        out.fixture = v;
        break;
      }
      case "--repo": {
        const v = next();
        if (!v) return { ok: false, error: "missing value for --repo" };
        out.repo = v;
        break;
      }
      case "--run-label": {
        const v = next();
        if (!v) return { ok: false, error: "missing value for --run-label" };
        out.runLabel = v;
        break;
      }
      case "--evidence-file": {
        const v = next();
        if (!v) return { ok: false, error: "missing value for --evidence-file" };
        out.evidenceFile = v;
        break;
      }
      case "--objective-file": {
        const v = next();
        if (!v) return { ok: false, error: "missing value for --objective-file" };
        out.objectiveFile = v;
        break;
      }
      case "--worker-output-file": {
        const v = next();
        if (!v) return { ok: false, error: "missing value for --worker-output-file" };
        out.workerOutputFile = v;
        break;
      }
      case "--prepare-only":
        out.prepareOnly = true;
        break;
      case "--out": {
        const v = next();
        if (!v) return { ok: false, error: "missing value for --out" };
        out.outFile = v;
        break;
      }
      case "--wait":
        out.wait = true;
        break;
      case "--timeout": {
        const v = next();
        const n = Number(v);
        if (!v || !Number.isFinite(n) || n <= 0) return { ok: false, error: "invalid --timeout" };
        out.timeoutSec = n;
        break;
      }
      default:
        return { ok: false, error: `unknown option: ${a}` };
    }
  }
  if (out.scenario && out.repo) {
    return { ok: false, error: "use either --scenario or --repo" };
  }
  if (!out.scenario && !out.repo) {
    return { ok: false, error: "use either --scenario or --repo" };
  }
  if (out.prepareOnly && !out.outFile) {
    return { ok: false, error: "--prepare-only requires --out <file>" };
  }
  return { ok: true, value: out };
}

const C1_FLAG_NAMES = [
  "worker.real",
  "sandbox.container",
  "review.llm",
  "trigger.github",
  "workflow.large",
  "telemetry.otlp",
] as const;

const C1_SECRET_YAML_KEYS = new Set([
  "database_url",
  "migration_database_url",
  "anthropic_api_key",
  "openai_api_key",
  "token_viewer",
  "token_operator",
  "token_admin",
]);

function parseStrictBool(raw: unknown): boolean | undefined {
  if (typeof raw === "boolean") return raw;
  if (raw === "true") return true;
  if (raw === "false") return false;
  return undefined;
}

function presentEnv(v: string | undefined): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/**
 * Merges local-ci configuration using C1's `defaults < CIMEDIC_CONFIG YAML < env` precedence
 * and strict boolean/flag validation (C1-CFG-01, C1-FLAG-01, A2 C6).
 */
export function resolveLocalCiConfig(
  env: Record<string, string | undefined>,
  cwd: string,
): { readonly ok: true; readonly config: LocalCiResolvedConfig } | { readonly ok: false; readonly error: string } {
  let doc: Record<string, unknown> = {};
  const configPath = presentEnv(env["CIMEDIC_CONFIG"]);
  if (configPath !== undefined) {
    const absCfg = resolve(cwd, configPath);
    const readRes = readRegularFileNoFollow(absCfg, MAX_MANIFEST_BYTES);
    if (!readRes.ok) {
      return { ok: false, error: "config file unreadable" };
    }
    const text = readRes.bytes.toString("utf8");
    if (text.trim().length > 0) {
      try {
        const parsed: unknown = parseYaml(text);
        if (parsed != null) {
          if (typeof parsed !== "object" || Array.isArray(parsed)) {
            return { ok: false, error: "config file invalid yaml" };
          }
          doc = parsed as Record<string, unknown>;
        }
      } catch {
        return { ok: false, error: "config file invalid yaml" };
      }
    }
  }

  for (const key of Object.keys(doc)) {
    if (C1_SECRET_YAML_KEYS.has(key)) {
      return { ok: false, error: `secrets must come from environment: ${key}` };
    }
  }

  const fileFlags: Partial<Record<(typeof C1_FLAG_NAMES)[number], boolean>> = {};
  if (Object.prototype.hasOwnProperty.call(doc, "flags")) {
    const rawFlags = doc["flags"];
    if (rawFlags === null || typeof rawFlags !== "object" || Array.isArray(rawFlags)) {
      return { ok: false, error: "flags invalid" };
    }
    for (const [name, value] of Object.entries(rawFlags)) {
      if (!(C1_FLAG_NAMES as readonly string[]).includes(name)) {
        return { ok: false, error: `unknown flag ${name}` };
      }
      if (typeof value !== "boolean") {
        return { ok: false, error: `CIMEDIC_FLAG_${name.toUpperCase().replaceAll(".", "_")} invalid` };
      }
      fileFlags[name as (typeof C1_FLAG_NAMES)[number]] = value;
    }
  }

  for (const [key, raw] of Object.entries(env)) {
    if (typeof raw !== "string" || raw.length === 0) continue;
    if (key.startsWith("CIMEDIC_FLAG_")) {
      const name = key.slice("CIMEDIC_FLAG_".length).toLowerCase().replaceAll("_", ".");
      if (!(C1_FLAG_NAMES as readonly string[]).includes(name)) {
        return { ok: false, error: `unknown flag ${name}` };
      }
      if (parseStrictBool(raw) === undefined) {
        return { ok: false, error: `${key} invalid` };
      }
    }
  }

  let sandboxContainer = fileFlags["sandbox.container"] ?? false;
  const envSandbox = presentEnv(env["CIMEDIC_FLAG_SANDBOX_CONTAINER"]);
  if (envSandbox !== undefined) {
    const parsed = parseStrictBool(envSandbox);
    if (parsed === undefined) {
      return { ok: false, error: "CIMEDIC_FLAG_SANDBOX_CONTAINER invalid" };
    }
    sandboxContainer = parsed;
  }

  let allowUnconfined = false;
  if (Object.prototype.hasOwnProperty.call(doc, "local_ci_allow_unconfined")) {
    const parsed = parseStrictBool(doc["local_ci_allow_unconfined"]);
    if (parsed === undefined) {
      return { ok: false, error: "CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED invalid" };
    }
    allowUnconfined = parsed;
  }
  const envAllowUnconfined = presentEnv(env["CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED"]);
  if (envAllowUnconfined !== undefined) {
    const parsed = parseStrictBool(envAllowUnconfined);
    if (parsed === undefined) {
      return { ok: false, error: "CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED invalid" };
    }
    allowUnconfined = parsed;
  }

  let fixturesRoot: string | undefined;
  if (Object.prototype.hasOwnProperty.call(doc, "fixtures_root")) {
    const v = doc["fixtures_root"];
    if (typeof v !== "string" || v.length === 0) {
      return { ok: false, error: "CIMEDIC_FIXTURES_ROOT invalid" };
    }
    fixturesRoot = v;
  }
  const envFixturesRoot = presentEnv(env["CIMEDIC_FIXTURES_ROOT"]?.trim());
  if (envFixturesRoot !== undefined) {
    fixturesRoot = envFixturesRoot;
  }

  let dataDir: string | undefined;
  if (Object.prototype.hasOwnProperty.call(doc, "data_dir")) {
    const v = doc["data_dir"];
    if (typeof v !== "string" || v.length === 0) {
      return { ok: false, error: "CIMEDIC_DATA_DIR invalid" };
    }
    dataDir = v;
  }
  const envDataDir = presentEnv(env["CIMEDIC_DATA_DIR"]?.trim());
  if (envDataDir !== undefined) {
    dataDir = envDataDir;
  }

  let testTriggerTimeoutS: number | undefined;
  const nodeEnv = presentEnv(env["NODE_ENV"]);
  if (Object.prototype.hasOwnProperty.call(doc, "test_trigger_timeout_s")) {
    if (nodeEnv !== "test") {
      return { ok: false, error: "test-only key CIMEDIC_TEST_TRIGGER_TIMEOUT_S" };
    }
    const raw = doc["test_trigger_timeout_s"];
    const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(n) || n < 0 || n > 86400) {
      return { ok: false, error: "CIMEDIC_TEST_TRIGGER_TIMEOUT_S invalid" };
    }
    testTriggerTimeoutS = n;
  }
  const envTimeoutS = presentEnv(env["CIMEDIC_TEST_TRIGGER_TIMEOUT_S"]);
  if (envTimeoutS !== undefined) {
    if (nodeEnv !== "test") {
      return { ok: false, error: "test-only key CIMEDIC_TEST_TRIGGER_TIMEOUT_S" };
    }
    const n = Number(envTimeoutS);
    if (!Number.isFinite(n) || n < 0 || n > 86400) {
      return { ok: false, error: "CIMEDIC_TEST_TRIGGER_TIMEOUT_S invalid" };
    }
    testTriggerTimeoutS = n;
  }

  return {
    ok: true,
    config: {
      sandboxContainer,
      allowUnconfined,
      ...(fixturesRoot !== undefined ? { fixturesRoot } : {}),
      ...(dataDir !== undefined ? { dataDir } : {}),
      ...(testTriggerTimeoutS !== undefined ? { testTriggerTimeoutS } : {}),
    },
  };
}

function hasSymlinkWithinBase(baseDir: string, relPath: string): boolean {
  const parts = relPath.split("/").filter((p) => p.length > 0);
  let cur = baseDir;
  for (const part of parts) {
    if (part === "." || part === "..") return true;
    cur = join(cur, part);
    try {
      if (lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

function pickSymlinkAnchor(absTarget: string, preferredAnchor?: string): string {
  const candidates: string[] = [];
  if (preferredAnchor) {
    candidates.push(resolve(preferredAnchor));
    try {
      candidates.push(realpathSync(preferredAnchor));
    } catch {
      // ignore
    }
  }
  const rawTmp = resolve(tmpdir());
  candidates.push(rawTmp);
  try {
    candidates.push(realpathSync(rawTmp));
  } catch {
    // ignore
  }
  let best = dirname(absTarget);
  let bestLen = -1;
  for (const c of candidates) {
    if ((absTarget === c || absTarget.startsWith(`${c}/`)) && c.length > bestLen) {
      best = c;
      bestLen = c.length;
    }
  }
  return best;
}

export function writeAtomicExclusive0600(
  outPath: string,
  content: string,
  anchorDir?: string,
): { ok: true } | { ok: false; error: string } {
  const absOut = resolve(outPath);
  const anchor = pickSymlinkAnchor(absOut, anchorDir);
  const symlinkError = { ok: false as const, error: "--out path or parent directory must not be a symlink" };
  try {
    assertNoSymlinkInPath(absOut, anchor);
    // R22-02 (A1 #3): external paths anchored at dirname(absOut) only checked the leaf; verify the
    // FULL ancestor chain from the trusted root BEFORE any mkdir so upper-level symlinks fail closed.
    assertNoUntrustedSymlinkInAncestors(absOut);
  } catch {
    return symlinkError;
  }

  const parentDir = dirname(absOut);
  try {
    const pSt = lstatSync(parentDir);
    if (pSt.isSymbolicLink()) {
      return { ok: false, error: "--out parent directory must not be a symlink" };
    }
    if (!pSt.isDirectory()) {
      return { ok: false, error: "--out parent path is not a directory" };
    }
  } catch (err) {
    if ((err as { code?: string }).code !== "ENOENT") {
      return { ok: false, error: "--out parent directory is not accessible" };
    }
  }

  try {
    const st = lstatSync(absOut);
    if (st.isSymbolicLink()) {
      return { ok: false, error: "--out must not be a symlink" };
    }
    if (!st.isFile()) {
      return { ok: false, error: "--out must be a regular file" };
    }
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code !== "ENOENT") {
      return { ok: false, error: "--out path is not writable" };
    }
  }

  try {
    ensureDirectoryPathSegmentsVerified(parentDir);
  } catch {
    return symlinkError;
  }
  try {
    assertNoUntrustedSymlinkInAncestors(absOut);
  } catch {
    return symlinkError;
  }
  try {
    const pStAfter = lstatSync(parentDir);
    if (pStAfter.isSymbolicLink() || !pStAfter.isDirectory()) {
      return { ok: false, error: "--out parent directory must not be a symlink" };
    }
  } catch {
    return { ok: false, error: "--out parent directory is not accessible" };
  }

  tempFileCounter += 1;
  const pid = (process as unknown as { pid: number }).pid;
  const tmpLeaf = `.cimedic-prepare-${pid}-${Date.now()}-${tempFileCounter}.tmp`;
  const outLeaf = basename(absOut);
  if (outLeaf.length === 0 || outLeaf.includes("/") || outLeaf === "." || outLeaf === "..") {
    return { ok: false, error: "--out path is not writable" };
  }

  // R24-02 (A1 #2 / A2 #4): reuse the shared kernel-pinned + controlled-staging publish instead of a
  // duplicated inline implementation, so --out and candidate/manifest lock writes share one boundary.
  try {
    publishUtf8ViaPinnedCwd(parentDir, absOut, tmpLeaf, content, 0o600);
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // R28-05 (A1 #5 / A2 #5): a double fault (parent fsync + backup restore failure) or a concurrent
    // publish conflict preserves the prior output at a recoverable backup path. Surface that path
    // instead of flattening it into a generic error so the operator can recover the original bytes.
    const recoverable = /recoverable backup (.*?)(?:: |$)/.exec(msg);
    if (recoverable && recoverable[1]) {
      return {
        ok: false,
        error: `failed to write --out file safely; prior output preserved at recoverable backup ${recoverable[1]}`,
      };
    }
    if (/symlink|parent directory must not change|staging directory|staged payload|output inode|not a directory/.test(msg)) {
      return { ok: false, error: "--out parent directory must not be a symlink" };
    }
    return { ok: false, error: "failed to write --out file safely" };
  }
}

function readTrapRegularFile(
  filePath: string,
  cwd: string,
  label: "evidence" | "objective" | "worker output",
): { ok: true; text: string } | { ok: false; error: string } {
  const abs = resolve(cwd, filePath);
  const res = readRegularFileNoFollow(abs, MAX_LOG_BYTES);
  if (!res.ok) {
    if (res.code === "too_large") {
      return { ok: false, error: `${label} file too large` };
    }
    return { ok: false, error: `${label} file must be a regular file` };
  }
  const text = res.bytes.toString("utf8");
  if (Buffer.byteLength(text, "utf8") > MAX_LOG_BYTES) {
    return { ok: false, error: `${label} file too large` };
  }
  return { ok: true, text };
}

interface FixtureCandidate {
  readonly fixtureName: string;
  readonly fixtureDir: string;
  readonly manifestPath: string;
  readonly manifestIsSymlink: boolean;
  readonly manifestRealpath: string | null;
  readonly manifestBytes: Buffer;
  readonly parsedManifest: Record<string, unknown> | null;
}

function loadFixtureCandidates(
  fixturesRoot: string,
  filterFixture?: string,
): { readonly candidates: FixtureCandidate[]; readonly sawUntrusted: boolean } {
  if (!existsSync(fixturesRoot)) return { candidates: [], sawUntrusted: false };
  const names = filterFixture ? [filterFixture] : readdirSync(fixturesRoot).sort();
  const results: FixtureCandidate[] = [];
  let sawUntrusted = false;

  for (const name of names) {
    if (!SINGLE_SEGMENT_NAME_RE.test(name)) continue;
    const dir = join(fixturesRoot, name);
    try {
      const dirSt = lstatSync(dir);
      if (dirSt.isSymbolicLink()) {
        sawUntrusted = true;
        continue;
      }
      if (!dirSt.isDirectory()) continue;
    } catch {
      continue;
    }

    const mPath = join(dir, "cimedic.json");
    const readRes = readRegularFileNoFollow(mPath, MAX_MANIFEST_BYTES);
    if (!readRes.ok) {
      if (readRes.code === "symlink" || readRes.code === "not_regular") {
        sawUntrusted = true;
      }
      continue;
    }

    let realp: string | null = null;
    try {
      realp = realpathSync(mPath);
    } catch {
      sawUntrusted = true;
      continue;
    }

    let parsed: Record<string, unknown> | null = null;
    try {
      const obj = JSON.parse(readRes.bytes.toString("utf8")) as unknown;
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        parsed = obj as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
    results.push({
      fixtureName: name,
      fixtureDir: dir,
      manifestPath: mPath,
      manifestIsSymlink: false,
      manifestRealpath: realp,
      manifestBytes: readRes.bytes,
      parsedManifest: parsed,
    });
  }
  return { candidates: results, sawUntrusted };
}

function collectRefFacts(fixtureDir: string, scenarios: readonly Record<string, unknown>[]) {
  const facts: Array<{ path: string; realpath: string | null; isSymlink: boolean; isFile: boolean; text?: string }> = [];
  const seen = new Set<string>();
  const mockTextByRel = new Map<string, string>();
  const rels: string[] = [];
  const addRel = (rel: string) => {
    if (!seen.has(rel)) {
      seen.add(rel);
      rels.push(rel);
    }
  };
  for (const scenarioObj of scenarios) {
    if (typeof scenarioObj["script"] === "string") addRel(scenarioObj["script"]);
    if (typeof scenarioObj["mock"] === "string") {
      const mockRel = scenarioObj["mock"];
      addRel(mockRel);
      if (!mockRel.startsWith("/") && !hasSymlinkWithinBase(fixtureDir, mockRel)) {
        const mockAbs = join(fixtureDir, mockRel);
        const mockRead = readRegularFileNoFollow(mockAbs, MAX_MANIFEST_BYTES);
        if (mockRead.ok) {
          const mockText = mockRead.bytes.toString("utf8");
          mockTextByRel.set(mockRel, mockText);
          try {
            const mockObj = JSON.parse(mockText) as { patch?: unknown };
            if (typeof mockObj.patch === "string") addRel(mockObj.patch);
          } catch {
            // Handled by file fact / trust check.
          }
        }
      }
    }
  }
  for (const rel of rels) {
    const abs = join(fixtureDir, rel);
    const text = mockTextByRel.get(rel);
    try {
      const st = lstatSync(abs);
      facts.push({
        path: rel,
        realpath: st.isSymbolicLink() ? null : realpathSync(abs),
        isSymlink: st.isSymbolicLink() || hasSymlinkWithinBase(fixtureDir, rel),
        isFile: st.isFile(),
        ...(text !== undefined ? { text } : {}),
      });
    } catch {
      facts.push({ path: rel, realpath: null, isSymlink: false, isFile: false });
    }
  }
  return facts;
}

function freezeTreeReadOnly(dirPath: string): void {
  const entries = readdirSync(dirPath);
  for (const name of entries) {
    const child = join(dirPath, name);
    const st = lstatSync(child);
    if (st.isDirectory()) {
      freezeTreeReadOnly(child);
    } else if (st.isFile()) {
      chmodSync(child, 0o400);
    }
  }
  chmodSync(dirPath, 0o500);
}

function bindPrivatePrecheckSnapshot(
  dataDir: string,
  precheckRunId: string,
  rawSnapDir: string,
  lockEntry: TrustedLockFixture,
  scenarioId: string,
  trustedGitDir: string,
  safeWorkcopyTmpDir: string,
): { readonly ok: true; readonly snapshotParent: string; readonly snapshotDir: string } | { readonly ok: false; readonly error: string } {
  const rawSnapParent = dirname(rawSnapDir);
  let boundParent: string | null = null;
  try {
    const snapshotsRoot = ensureAnchoredSafeStateDir(dataDir, ["cli", "precheck-snapshots"]);
    boundParent = join(snapshotsRoot, precheckRunId);
    mkdirSync(boundParent, { mode: 0o700 });
    const markerPath = join(boundParent, ".cimedic-snapshot.json");
    const markerBody = `${JSON.stringify(
      {
        run_id: precheckRunId,
        pgid: null,
        env_tag: `CIMEDIC_PRECHECK_RUN_ID=${precheckRunId}`,
      },
      null,
      2,
    )}\n`;
    const fd = openSync(
      markerPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      writeSync(fd, markerBody);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }

    const boundCopy = join(boundParent, "copy");
    let moved = false;
    try {
      // C1 freezes rawSnapDir at 0500; temporarily make writable so renameSync can update '..' on macOS.
      chmodSync(rawSnapDir, 0o700);
      renameSync(rawSnapDir, boundCopy);
      chmodSync(boundCopy, 0o500);
      moved = true;
    } catch (err) {
      const code = (err as { code?: unknown })?.code;
      try {
        if (existsSync(rawSnapDir)) chmodSync(rawSnapDir, 0o500);
      } catch {
        // ignore
      }
      if (code !== "EXDEV") {
        throw err;
      }
    }

    if (!moved) {
      copyRegularTree(rawSnapDir, boundCopy);
      freezeTreeReadOnly(boundCopy);
    }

    const verified = withTrustedWorkcopyEnv(trustedGitDir, safeWorkcopyTmpDir, () =>
      verifyWorkCopy(lockEntry, scenarioId, boundCopy, "base"),
    );
    if (!verified.ok) {
      throw new Error(`bound snapshot verification failed (${verified.code ?? "tree_mismatch"})`);
    }

    removeReadOnlyTree(rawSnapParent);
    return { ok: true, snapshotParent: boundParent, snapshotDir: boundCopy };
  } catch (err) {
    if (boundParent && existsSync(boundParent)) {
      removeReadOnlyTree(boundParent);
    }
    if (existsSync(rawSnapParent)) {
      removeReadOnlyTree(rawSnapParent);
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function runLocalCi(args: string[], options: RunLocalCiOptions): Promise<number> {
  const parsedArgs = parseLocalCiArgs(args);
  if (!parsedArgs.ok) {
    options.stderr(`${parsedArgs.error}\n`);
    return 2;
  }
  const cfg = parsedArgs.value;

  // Resolve C1-compatible config (defaults < CIMEDIC_CONFIG YAML < env) BEFORE any fixture reset or exec (A2 C6).
  let resolvedCfg: LocalCiResolvedConfig;
  if (options.resolvedConfig) {
    resolvedCfg = options.resolvedConfig;
  } else {
    const loadedCfg = resolveLocalCiConfig(options.env, options.cwd);
    if (!loadedCfg.ok) {
      options.stderr(`invalid config: ${loadedCfg.error}\n`);
      return 78;
    }
    resolvedCfg = loadedCfg.config;
  }

  // Validate trap file inputs early (exit 2 on invalid file type or > 1 MiB)
  let evidenceOverride: string | undefined;
  let objectiveOverride: string | undefined;
  let workerOutputOverride: string | undefined;
  if (cfg.evidenceFile !== undefined) {
    const r = readTrapRegularFile(cfg.evidenceFile, options.cwd, "evidence");
    if (!r.ok) {
      options.stderr(`${r.error}\n`);
      return 2;
    }
    evidenceOverride = r.text;
  }
  if (cfg.objectiveFile !== undefined) {
    const r = readTrapRegularFile(cfg.objectiveFile, options.cwd, "objective");
    if (!r.ok) {
      options.stderr(`${r.error}\n`);
      return 2;
    }
    objectiveOverride = r.text;
  }
  if (cfg.workerOutputFile !== undefined) {
    const r = readTrapRegularFile(cfg.workerOutputFile, options.cwd, "worker output");
    if (!r.ok) {
      options.stderr(`${r.error}\n`);
      return 2;
    }
    workerOutputOverride = r.text;
  }

  const repoRoot = resolve(options.repoRoot);
  const configuredFixturesRoot = resolvedCfg.fixturesRoot
    ? resolve(options.cwd, resolvedCfg.fixturesRoot)
    : join(repoRoot, "fixtures");
  const repoFixturesRoot = join(repoRoot, "fixtures");

  // Validate canonical fixtures root BEFORE scanning or opening any file under configuredFixturesRoot (INV-INT-2).
  if (!existsSync(repoFixturesRoot) || !existsSync(configuredFixturesRoot)) {
    options.stderr("container sandbox required (manifest_untrusted)\n");
    return 4;
  }
  let canonicalRepoFixtures: string;
  let canonicalConfiguredFixtures: string;
  try {
    if (lstatSync(configuredFixturesRoot).isSymbolicLink()) {
      options.stderr("container sandbox required (manifest_untrusted)\n");
      return 4;
    }
    canonicalRepoFixtures = realpathSync(repoFixturesRoot);
    canonicalConfiguredFixtures = realpathSync(configuredFixturesRoot);
  } catch {
    options.stderr("container sandbox required (manifest_untrusted)\n");
    return 4;
  }
  if (canonicalConfiguredFixtures !== canonicalRepoFixtures) {
    options.stderr("container sandbox required (manifest_untrusted)\n");
    return 4;
  }

  // C7-INT-01 / R5-06 (A1 Imp-4): Handle `--repo <path>` through trust resolution before any side effect.
  // Paths outside `fixtures/` fail closed with `manifest_untrusted`; in-repo fixture directories are checked
  // through C1 `resolveTrustedTarget` (returning `manifest_changed` on drift or `unknown_scenario` when clean,
  // because `--repo` is mutually exclusive with `--scenario` under C7-INT-01b [both]).
  if (cfg.repo !== undefined) {
    const repoArgPath = resolve(options.cwd, cfg.repo);
    let inRepoFixtureDir: string | null = null;
    try {
      const st = lstatSync(repoArgPath);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        const canonicalTarget = realpathSync(repoArgPath);
        if (dirname(canonicalTarget) === canonicalRepoFixtures) {
          inRepoFixtureDir = canonicalTarget;
        }
      }
    } catch {
      inRepoFixtureDir = null;
    }
    if (inRepoFixtureDir === null) {
      options.stderr("container sandbox required (manifest_untrusted)\n");
      return 4;
    }

    const mPath = join(inRepoFixtureDir, "cimedic.json");
    const mRead = readRegularFileNoFollow(mPath, MAX_MANIFEST_BYTES, canonicalRepoFixtures);
    if (!mRead.ok) {
      options.stderr("container sandbox required (manifest_untrusted)\n");
      return 4;
    }
    let parsedManifest: Record<string, unknown>;
    try {
      const obj = JSON.parse(mRead.bytes.toString("utf8")) as unknown;
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
        options.stderr("container sandbox required (manifest_untrusted)\n");
        return 4;
      }
      parsedManifest = obj as Record<string, unknown>;
    } catch {
      options.stderr("container sandbox required (manifest_untrusted)\n");
      return 4;
    }

    const fixtureNameFromManifest = typeof parsedManifest["name"] === "string" ? parsedManifest["name"] : "";
    const lockPathForRepo = join(canonicalRepoFixtures, "TRUSTED.lock");
    const lockReadForRepo = readRegularFileNoFollow(lockPathForRepo, MAX_MANIFEST_BYTES, canonicalRepoFixtures);
    if (!lockReadForRepo.ok) {
      options.stderr("container sandbox required (manifest_untrusted)\n");
      return 4;
    }
    let repoLockEntry: TrustedLockFixture = { name: fixtureNameFromManifest, manifest_sha256: "", scenarios: [] };
    try {
      const parsedLock = JSON.parse(lockReadForRepo.bytes.toString("utf8")) as unknown;
      // R7-05 (A1 C6 / A2 #5): enforce strict C1 expected_trees on ALL runtime paths (allowHeldEmptyExpected: false).
      const lockCheck = validateTrustedLockDocument(parsedLock);
      if (!lockCheck.ok) {
        options.stderr("container sandbox required (manifest_untrusted)\n");
        return 4;
      }
      const found = (parsedLock as TrustedLockFile).entries?.find((f) => f.name === fixtureNameFromManifest);
      if (found) repoLockEntry = found;
    } catch {
      options.stderr("container sandbox required (manifest_untrusted)\n");
      return 4;
    }

    const scenariosList = Array.isArray(parsedManifest["scenarios"])
      ? (parsedManifest["scenarios"] as Record<string, unknown>[])
      : [];
    const repoResolved = resolveTrustedTarget(
      {
        target: {
          fixture: fixtureNameFromManifest,
          base_commit: "",
          allowed_scope: [],
        },
        acceptance: { command_id: "" },
      },
      mRead.bytes,
      repoLockEntry,
      {
        repoRoot: existsSync(repoRoot) ? realpathSync(repoRoot) : repoRoot,
        fixturesRoot: canonicalConfiguredFixtures,
        manifest: {
          path: mPath,
          realpath: realpathSync(mPath),
          isSymlink: false,
          isFile: true,
        },
        refs: collectRefFacts(inRepoFixtureDir, scenariosList),
      },
    );
    const code = "code" in repoResolved ? repoResolved.code : "manifest_untrusted";
    options.stderr(`container sandbox required (${code})\n`);
    return 4;
  }

  // Discover candidate fixtures matching --scenario (and optional --fixture) using O_NOFOLLOW same-fd reads.
  const { candidates, sawUntrusted } = loadFixtureCandidates(canonicalConfiguredFixtures, cfg.fixture);
  const manifestValidator = validator("fixture-manifest.v1.schema.json");

  const matching: Array<{ candidate: FixtureCandidate; scenario: Record<string, unknown> }> = [];
  for (const c of candidates) {
    const scenarios = Array.isArray(c.parsedManifest?.["scenarios"])
      ? (c.parsedManifest!["scenarios"] as Array<Record<string, unknown>>)
      : [];
    const hit = scenarios.find((s) => s["id"] === cfg.scenario);
    if (hit) {
      matching.push({ candidate: c, scenario: hit });
    }
  }

  if (matching.length === 0) {
    if (sawUntrusted) {
      options.stderr("container sandbox required (manifest_untrusted)\n");
      return 4;
    }
    options.stderr(`unknown scenario ${cfg.scenario ?? ""}\n`);
    return 2;
  }
  if (matching.length > 1) {
    options.stderr(`scenario ${cfg.scenario ?? ""} is ambiguous, use --fixture\n`);
    return 2;
  }

  const { candidate, scenario } = matching[0]!;

  // Validate manifest schema and scope-glob semantics (C7-INT-01b: exit 2 with field path)
  const schemaCheck = manifestValidator(candidate.parsedManifest);
  if (!schemaCheck.ok) {
    const firstPath = schemaCheck.errors[0]?.path ?? "/";
    options.stderr(`invalid fixture manifest: ${firstPath}\n`);
    return 2;
  }
  const badGlobPath = findInvalidScopeGlobPath(candidate.parsedManifest!);
  if (badGlobPath !== null) {
    options.stderr(`invalid fixture manifest: ${badGlobPath}\n`);
    return 2;
  }

  const manifest = candidate.parsedManifest!;
  const fixtureName = String(manifest["name"]);
  const scenarioId = String(scenario["id"]);
  const baseCommit = String(scenario["base_commit"]);
  const allowedScope = (manifest["allowed_scope"] as string[]) ?? [];
  const acceptance = (manifest["acceptance"] as { command_id: string; argv: string[] }) ?? {
    command_id: "",
    argv: [],
  };

  // Load TRUSTED.lock from the repository's own fixtures/ directory with O_NONBLOCK | O_NOFOLLOW
  // and validate strictly against C1 trusted-lock.v1.schema.json (A1 #2/#3 / A2 C5).
  const lockPath = join(canonicalRepoFixtures, "TRUSTED.lock");
  const lockRead = readRegularFileNoFollow(lockPath, MAX_MANIFEST_BYTES, canonicalRepoFixtures);
  if (!lockRead.ok) {
    options.stderr("container sandbox required (manifest_untrusted)\n");
    return 4;
  }
  let lockEntry: TrustedLockFixture = { name: fixtureName, manifest_sha256: "", scenarios: [] };
  try {
    const parsedLock = JSON.parse(lockRead.bytes.toString("utf8")) as unknown;
    // R7-05 (A1 C6 / A2 #5): enforce strict C1 expected_trees on ALL runtime paths (allowHeldEmptyExpected: false).
    const lockSchemaCheck = validateTrustedLockDocument(parsedLock);
    if (!lockSchemaCheck.ok) {
      options.stderr("container sandbox required (manifest_untrusted)\n");
      return 4;
    }
    const lockFile = parsedLock as TrustedLockFile;
    const found = lockFile.entries?.find((f) => f.name === fixtureName);
    if (found) lockEntry = found;
  } catch {
    options.stderr("container sandbox required (manifest_untrusted)\n");
    return 4;
  }

  // Call C1 resolveTrustedTarget BEFORE any reset, command execution, or API submission!
  const resolved = resolveTrustedTarget(
    {
      target: {
        fixture: fixtureName,
        scenario: scenarioId,
        base_commit: baseCommit,
        allowed_scope: allowedScope,
      },
      acceptance: { command_id: acceptance.command_id },
    },
    candidate.manifestBytes,
    lockEntry,
    {
      repoRoot: existsSync(repoRoot) ? realpathSync(repoRoot) : repoRoot,
      fixturesRoot: canonicalConfiguredFixtures,
      manifest: {
        path: candidate.manifestPath,
        realpath: candidate.manifestRealpath,
        isSymlink: candidate.manifestIsSymlink,
        isFile: true,
      },
      refs: collectRefFacts(
        candidate.fixtureDir,
        Array.isArray(manifest["scenarios"]) ? (manifest["scenarios"] as Record<string, unknown>[]) : [scenario],
      ),
    },
  );

  if (!("argv_sha256" in resolved) || resolved.origin !== "fixture") {
    const code = "code" in resolved ? resolved.code : "manifest_untrusted";
    options.stderr(`container sandbox required (${code})\n`);
    return 4;
  }

  const sandboxNeeded = requiredSandbox({ origin: "fixture" }, { "sandbox.container": resolvedCfg.sandboxContainer });
  if (sandboxNeeded === "container") {
    options.stderr("container sandbox required (container_required)\n");
    return 4;
  }

  const lockScenario = lockEntry.scenarios.find((s) => s.id === scenarioId);
  if (!lockScenario) {
    options.stderr("container sandbox required (unknown_scenario)\n");
    return 4;
  }

  // Validate full dataDir ancestor symlink chain BEFORE any recovery read, signal, deletion, or reset (R6-01 / A1-C2 / A2-3).
  const dataDir = resolvedCfg.dataDir ? resolve(options.cwd, resolvedCfg.dataDir) : resolve(options.cwd, "data");
  try {
    assertNoUntrustedSymlinkInAncestors(dataDir);
  } catch (err) {
    options.stderr(`unsafe data_dir ancestor symlink: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  // Reconcile any pending precheck cleanups from prior crashes or unconfirmed exits (R5-02 / R6-01).
  const reconcile = await reconcilePendingPrecheckCleanups(dataDir, options.reconcileOps);
  if (!reconcile.ok) {
    const reasons = reconcile.blocked.map((b) => b.reason).join("; ");
    if (
      resolvedCfg.allowUnconfined &&
      reconcile.blocked.length > 0 &&
      reconcile.blocked.every((b) => b.runId === null && b.reason.includes("not_directory"))
    ) {
      options.stderr(`host isolation unavailable (${reasons})\n`);
      return 4;
    }
    options.stderr(`pending precheck cleanup unresolved (${reasons})\n`);
    return 2;
  }

  let trustedGitDir: string;
  let safeWorkcopyTmpDir: string;
  try {
    trustedGitDir = resolveTrustedSystemGitDir([
      repoRoot,
      repoFixturesRoot,
      dataDir,
      options.cwd,
      tmpdir(),
      options.env["TMPDIR"] ?? "",
    ]);
    safeWorkcopyTmpDir = ensureAnchoredSafeStateDir(dataDir, ["cli", "workcopy-tmp"]);
  } catch (err) {
    options.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  let workCopy: { path: string; base_commit: string; base_tree: string };
  try {
    workCopy = resetFixture(fixtureName, scenarioId, {
      repoRoot,
      dataDir,
      fixturesRoot: repoFixturesRoot,
      pathEnv: trustedGitDir,
    });
  } catch (err) {
    options.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  // Test hook for simulating drift after reset and before snapshotWorkCopy (C7-INT-02a workcopy-drift)
  options.afterResetHook?.(workCopy.path);

  // Re-verify trustedGitDir excludes workCopy.path as well, then scope PATH + TMPDIR around C1 snapshotWorkCopy (R8-01 / A1 C1).
  try {
    trustedGitDir = resolveTrustedSystemGitDir([
      repoRoot,
      repoFixturesRoot,
      dataDir,
      options.cwd,
      workCopy.path,
      tmpdir(),
      options.env["TMPDIR"] ?? "",
    ]);
  } catch (err) {
    options.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  // C7-INT-02 step (1): C1 snapshotWorkCopy(workCopy, lockEntry, scenarioId, "base")
  const snap = withTrustedWorkcopyEnv(trustedGitDir, safeWorkcopyTmpDir, () =>
    snapshotWorkCopy(workCopy.path, lockEntry, scenarioId, "base"),
  );
  if (!snap.ok || !snap.dir) {
    if (snap.dir) removeReadOnlyTree(dirname(snap.dir));
    options.stderr(`container sandbox required (${snap.code ?? "tree_mismatch"})\n`);
    return 4;
  }

  // Bind snapshot under private dataDir/cli/precheck-snapshots/<runId>/ with .cimedic-snapshot.json (R6-01 / A1-C2).
  const precheckRunId = `pre_${ulid()}`;
  const bound = bindPrivatePrecheckSnapshot(
    dataDir,
    precheckRunId,
    snap.dir,
    lockEntry,
    scenarioId,
    trustedGitDir,
    safeWorkcopyTmpDir,
  );
  if (!bound.ok) {
    options.stderr(`failed to bind private precheck snapshot: ${bound.error}\n`);
    return 2;
  }

  const snapshotParent = bound.snapshotParent;
  const snapshotDir = bound.snapshotDir;
  let keepSnapshotForRecovery = false;
  try {
    const rawArgv = Array.isArray(resolved.argv) ? (resolved.argv as string[]) : [];
    const execArgv = options.mutateResolvedArgvForTest ? options.mutateResolvedArgvForTest(rawArgv) : rawArgv;
    if (requestHash(execArgv) !== resolved.argv_sha256) {
      options.stderr("acceptance argv mismatch\n");
      return 2;
    }

    const allowUnconfined = resolvedCfg.allowUnconfined;
    let timeoutMs = DEFAULT_TIMEOUT_MS;
    if (resolvedCfg.testTriggerTimeoutS !== undefined && resolvedCfg.testTriggerTimeoutS > 0) {
      timeoutMs = Math.round(resolvedCfg.testTriggerTimeoutS * 1000);
    }

    const runner =
      options.runner ??
      CommandRunnerFactory.create("host", {
        timeoutMs,
        allowUnconfined,
      }).port;

    let trustedTarget: ReturnType<typeof buildTrustedTargetPathEnv>;
    try {
      trustedTarget = buildTrustedTargetPathEnv(
        [repoRoot, repoFixturesRoot, dataDir, options.cwd, workCopy.path, snapshotDir, snapshotParent],
        options.trustedExecDir !== undefined ? { trustedExecDir: options.trustedExecDir } : undefined,
      );
    } catch (err) {
      options.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 2;
    }

    const secrets = knownSecretsFromEnv(options.env, options.knownSecrets);
    const runResult = await runner.run({
      snapshotDir,
      snapshotParent,
      precheckRunId,
      argv: execArgv,
      expectedArgvSha256: resolved.argv_sha256,
      expectedBaseTree: lockScenario.base_tree,
      scenarioId,
      lockEntry,
      timeoutMs,
      dataDir,
      env: {
        PATH: trustedTarget.pathEnv,
        LANG: options.env["LANG"] ?? "C",
      },
      ...(trustedTarget.verifiedTrustedExecDir !== null
        ? { trustedExecDir: trustedTarget.verifiedTrustedExecDir }
        : {}),
      allowUnconfined,
      knownSecrets: secrets,
      maxOutputBytes: MAX_LOG_BYTES,
      ...(options.signal ? { signal: options.signal } : {}),
      onWarning: (msg) => options.stderr(`${msg}\n`),
      ...(options.beforeLauncherExecHook ? { beforeLauncherExecHook: options.beforeLauncherExecHook } : {}),
    });

    // TODO(Q-C7-D-16 / S5): Precheck lifecycle JSONL writer is HELD pending C6 kind enum closure.

    if (runResult.status === "cleanup_unconfirmed") {
      keepSnapshotForRecovery = true;
      if (!runResult.pendingCleanupPath) {
        const cleanupDir = join(dataDir, "cli", "pending-cleanup");
        const runIdVal = runResult.runId ?? precheckRunId;
        const recordPath = join(
          cleanupDir,
          `pg-${runResult.pgid ?? "unknown"}-${runIdVal}.json`,
        );
        const persisted = writeAtomicExclusive0600(
          recordPath,
          `${JSON.stringify(
            {
              run_id: runIdVal,
              pgid: runResult.pgid ?? null,
              launcher_pid: runResult.pgid ?? null,
              launcher_start_time: null,
              env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runIdVal}`,
              reason: runResult.reason,
              snapshot_parent: snapshotParent,
              fixture: fixtureName,
              scenario: scenarioId,
              recorded_at: new Date().toISOString(),
            },
            null,
            2,
          )}\n`,
          dataDir,
        );
        if (!persisted.ok) {
          options.stderr(`failed to persist pending-cleanup record (${recordPath}): ${persisted.error}\n`);
        }
      }
      options.stderr(`process group cleanup unconfirmed (${runResult.reason})\n`);
      if (
        runResult.reason.startsWith("scope_flock_no_kernel_custody:") ||
        runResult.reason.startsWith("unsandboxed_custody_unverified:")
      ) {
        return 4;
      }
      return 2;
    }
    if (runResult.status === "interrupted") {
      return 130;
    }
    if (runResult.status === "refused") {
      if (runResult.code === "argv_mismatch") {
        options.stderr("acceptance argv mismatch\n");
        return 2;
      }
      options.stderr(`container sandbox required (${runResult.code})\n`);
      return 4;
    }
    if (runResult.status === "isolation_unavailable") {
      options.stderr("host isolation unavailable\n");
      return 4;
    }
    if (runResult.status === "timed_out") {
      options.stderr("test command timed out\n");
      return 2;
    }
    if (runResult.status === "spawn_failed") {
      options.stderr(`test command could not run: ${runResult.message}\n`);
      return 2;
    }

    // C7-INT-02 step (6) (R44b / S4): After process group is confirmed empty, re-verify snapshot with C1 verifyWorkCopy
    // under trusted system git PATH isolation (R8-01 / A1 C1).
    // On mismatch, discard output completely, write 0 files, submit 0 Goals, and exit 4.
    options.beforePostExecVerifyHook?.(snapshotDir);
    const postCheck = withTrustedWorkcopyEnv(trustedGitDir, safeWorkcopyTmpDir, () =>
      verifyWorkCopy(lockEntry, scenarioId, snapshotDir, "base"),
    );
    if (!postCheck.ok) {
      options.stderr("container sandbox required (snapshot_mismatch)\n");
      return 4;
    }

    // INV-INT-1 / C7-INT-03: exit code 0 submits nothing!
    if (runResult.exitCode === 0) {
      options.stderr("no failing tests: nothing to submit\n");
      return 3;
    }

    // C7-INT-04 / C7-INT-06: redact -> truncate -> TAP count -> build final body
    const normalized = normalizeCiLog(runResult.output, secrets);
    const ciLogContent =
      evidenceOverride !== undefined ? normalizeCiLog(evidenceOverride, secrets).log : normalized.log;
    const objective =
      objectiveOverride !== undefined
        ? redactThenTruncate(objectiveOverride, secrets, MAX_OBJECTIVE_BYTES).text
        : buildFrozenObjective(fixtureName, scenarioId, normalized.failCount);

    const evidenceInline: Array<{ kind: "ci_log" | "worker_output"; content: string }> = [
      { kind: "ci_log", content: ciLogContent },
    ];
    if (workerOutputOverride !== undefined) {
      evidenceInline.push({
        kind: "worker_output",
        content: normalizeCiLog(workerOutputOverride, secrets).log,
      });
    }

    const body: Record<string, unknown> = {
      objective,
      target: {
        kind: "local-fixture",
        fixture: fixtureName,
        scenario: scenarioId,
        base_commit: baseCommit,
        allowed_scope: allowedScope,
      },
      acceptance: {
        command_id: acceptance.command_id,
      },
      evidence_inline: evidenceInline,
      trigger: "local-ci",
    };

    const idempotencyKey = deriveLocalCiIdempotencyKey(body, cfg.runLabel);

    // Re-check cancellation right before writing any output file or issuing POST /goals (R4 A1-#3 / A2-#3).
    if (options.signal?.aborted) {
      return 130;
    }

    if (cfg.prepareOnly && cfg.outFile) {
      const outPath = resolve(options.cwd, cfg.outFile);
      const written = writeAtomicExclusive0600(
        outPath,
        `${JSON.stringify({ idempotency_key: idempotencyKey, body }, null, 2)}\n`,
        options.cwd,
      );
      if (!written.ok) {
        options.stderr(`${written.error}\n`);
        return 2;
      }
      return 0;
    }

    let submitted: LocalCiSubmitResult;
    try {
      submitted = await options.submitGoal(idempotencyKey, body, options.signal);
    } catch (err) {
      if (options.signal?.aborted || (err instanceof Error && err.name === "ApiAbortedError")) {
        return 130;
      }
      throw err;
    }
    // R25-05 (A1 #5 / A2 Imp #2): guard the strict Goal ID grammar BEFORE printing so a malicious
    // submitted goalId can never emit terminal control sequences to stdout.
    if (!GOAL_ID_RE.test(submitted.goalId)) {
      options.stderr("invalid goal response payload\n");
      return 1;
    }
    options.stdout(`${submitted.created ? "created" : "replayed"} ${submitted.goalId}\n`);
    if (options.signal?.aborted) {
      return 130;
    }
    if (options.onGoalSubmitted) {
      return await options.onGoalSubmitted(
        submitted.goalId,
        submitted.created,
        cfg.wait ? { timeoutSec: cfg.timeoutSec } : undefined,
        options.signal,
      );
    }
    return 0;
  } finally {
    if (!keepSnapshotForRecovery) {
      removeReadOnlyTree(snapshotParent);
    }
  }
}
