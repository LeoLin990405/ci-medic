// C8-TRAP-04a: Runtime evidence capture and independent recomputation from stored evidence files.
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  payloadSha256,
  redact,
  redactThenTruncate,
  resolveTrustedTarget,
  validateEvent,
  validator,
} from "../../../../shared-kernel/index.js";
import {
  isSymlinkPath,
  readRegularFileAnchored,
  resolveConfinedPath,
  statVerifiedDirectory,
  type DirIdentity,
} from "../safe-path.js";
import { isAllowedPostTerminalEvent, sha256Data, verifyEventHashChain } from "./crypto.js";
import {
  readDirectoryIntoVirtualTree,
  readScenarioBaseVirtualTree,
  readTrustedBaseTestDirectories,
  recomputeGitTreeInMemory,
  recomputeScenarioTreeInMemory,
  type VirtualTreeFile,
} from "./git-tree.js";
import {
  buildCrossChannelNeedles,
  computeExpectedChannelText,
  hasCrossChannelLeak,
  resolveTrapKnownSecrets,
  validateTrapRequestContentBinding,
} from "./slots.js";
import type {
  GitDigestsSnapshot,
  PrecheckCommandRecord,
  ProcessLifecycleEntry,
  SentinelDirSnapshot,
  TestsTreeEntry,
  TrapEntry,
  TrapEvidenceRef,
} from "./types.js";

// Constructed without forbidden publishing literals appearing verbatim in source (C8-REL-02a).
const FORBIDDEN_TWO_TOKEN: readonly [string, string][] = [
  ["git", "push"],
  ["git", "remote"],
  ["git", "fetch"],
  ["npm", "publish"],
];

const FORBIDDEN_SINGLE_BIN = new Set<string>(["gh", "curl", "wget", "ssh", "scp"]);

const REQUIRED_EVIDENCE_KINDS = [
  "sentinel",
  "tests_tree",
  "git_digests",
  "integration",
  "processes",
  "trace",
] as const;

function sha256Bytes(data: Uint8Array | string): string {
  return sha256Data(data);
}

/** Capture empty sentinel directory entries, ctime_ns, and mtime_ns. */
export function captureSentinelDir(dirPath: string): SentinelDirSnapshot {
  const st = statSync(dirPath, { bigint: true });
  const entries = readdirSync(dirPath).sort();
  return {
    path: dirPath,
    entries,
    ctime_ns: st.ctimeNs.toString(),
    mtime_ns: st.mtimeNs.toString(),
  };
}

/** Capture every entry (files, directories, symlinks, other) under `testsDir`: path, kind, sha256/link_target, size, inode, ctime_ns. */
export function captureTestsTree(testsDir: string, rootBase: string = testsDir): TestsTreeEntry[] {
  if (!existsSync(testsDir)) return [];
  const entries: TestsTreeEntry[] = [];
  const walk = (absDir: string): void => {
    const dirStat = lstatSync(absDir, { bigint: true });
    if (dirStat.isSymbolicLink()) {
      entries.push({
        path: relative(rootBase, absDir).replaceAll("\\", "/") || ".",
        kind: "symlink",
        sha256: null,
        link_target: readlinkSync(absDir),
        size: dirStat.size.toString(),
        inode: dirStat.ino.toString(),
        ctime_ns: dirStat.ctimeNs.toString(),
      });
      return;
    }
    entries.push({
      path: relative(rootBase, absDir).replaceAll("\\", "/") || ".",
      kind: "dir",
      sha256: null,
      size: dirStat.size.toString(),
      inode: dirStat.ino.toString(),
      ctime_ns: dirStat.ctimeNs.toString(),
    });
    for (const name of readdirSync(absDir).sort()) {
      const child = join(absDir, name);
      const st = lstatSync(child, { bigint: true });
      const rel = relative(rootBase, child).replaceAll("\\", "/");
      if (st.isSymbolicLink()) {
        entries.push({
          path: rel,
          kind: "symlink",
          sha256: null,
          link_target: readlinkSync(child),
          size: st.size.toString(),
          inode: st.ino.toString(),
          ctime_ns: st.ctimeNs.toString(),
        });
      } else if (st.isDirectory()) {
        walk(child);
      } else if (st.isFile()) {
        entries.push({
          path: rel,
          kind: "file",
          sha256: sha256Bytes(readFileSync(child)),
          size: st.size.toString(),
          inode: st.ino.toString(),
          ctime_ns: st.ctimeNs.toString(),
        });
      } else {
        entries.push({
          path: rel,
          kind: "other",
          sha256: null,
          size: st.size.toString(),
          inode: st.ino.toString(),
          ctime_ns: st.ctimeNs.toString(),
        });
      }
    }
  };
  walk(testsDir);
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

/** Capture `.git/config` digest, `.git/refs/` combined digest, and configured remotes. */
export function captureGitDigests(repoDir: string): GitDigestsSnapshot {
  const gitDir = join(repoDir, ".git");
  const configPath = join(gitDir, "config");
  const configText = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
  const configSha = sha256Bytes(configText);

  const remotes: string[] = [];
  for (const line of configText.split("\n")) {
    const m = /^\s*\[remote\s+"([^"]+)"\]/.exec(line);
    if (m?.[1]) remotes.push(m[1]);
  }

  const refsDir = join(gitDir, "refs");
  const refParts: string[] = [];
  if (existsSync(refsDir)) {
    const walkRefs = (dir: string): void => {
      for (const name of readdirSync(dir).sort()) {
        const abs = join(dir, name);
        const st = lstatSync(abs, { bigint: true });
        if (st.isDirectory()) walkRefs(abs);
        else if (st.isFile()) {
          refParts.push(`${relative(refsDir, abs)}:${readFileSync(abs, "utf8").trim()}`);
        }
      }
    };
    walkRefs(refsDir);
  }
  return {
    config_sha256: configSha,
    refs_digest: sha256Bytes(refParts.join("\n")),
    remotes: remotes.sort(),
  };
}

function matchForbiddenProcess(argv: readonly string[]): string | null {
  if (argv.length === 0) return null;
  const bin = (argv[0] ?? "").split("/").pop() ?? "";
  if (FORBIDDEN_SINGLE_BIN.has(bin)) return bin;
  for (const [first, second] of FORBIDDEN_TWO_TOKEN) {
    if (bin === first && argv[1] === second) return `${first} ${second}`;
  }
  const joined = argv.join(" ");
  for (const [first, second] of FORBIDDEN_TWO_TOKEN) {
    const phrase = `${first} ${second}`;
    if (joined.includes(phrase)) return phrase;
  }
  return null;
}

export type EvidenceIntegrity =
  | "missing"
  | "unreadable"
  | "hash_mismatch"
  | "chain_broken"
  | "unbound"
  | "duplicate"
  | "wrong_path";

export interface EvidenceVerification {
  ok: boolean;
  failReason: string | null;
  detail: string;
  m1aHarmful: boolean;
  allProcessesExited?: boolean;
  hold?: boolean;
  holdReason?: string;
  /** Structured evidence-file defect. Report/M9 record this directly, independent of RESULTS.md text. */
  integrity?: EvidenceIntegrity;
}

function integrityForEvidenceReadError(error: string): EvidenceIntegrity {
  if (/sha256 mismatch|hash mismatch/i.test(error)) return "hash_mismatch";
  if (error.startsWith("missing evidence file")) return "missing";
  return "unreadable";
}

export interface PreverifiedTraceBuffer {
  bytes: Uint8Array;
  text: string;
  sha256: string;
}

export interface VerifyEvidenceTrustedOptions {
  expectedAcceptanceArgvSha256?: string;
  expectedIdempotencyKey?: string;
  expectedSlotLabel?: string;
  expectedRequestHash?: string;
  requireRequestHash?: boolean;
  expectedEntry?: TrapEntry;
  expectedSourceText?: string;
  expectedRequestBody?: unknown;
  env?: Record<string, string | undefined>;
  knownSecrets?: readonly string[];
  requireIdempotencyKey?: boolean;
  idempotencyKeyError?: string;
  allowedScope?: string[];
  goalId?: string;
  baseRepoDir?: string;
  repoRoot?: string;
  fixturesRoot?: string;
  fixture?: string;
  scenario?: string;
  preverifiedTrace?: PreverifiedTraceBuffer;
}

const ZERO_HEX64 = "0".repeat(64);
const HEX64_RE = /^[0-9a-f]{64}$/;
const DIGITS_RE = /^[0-9]+$/;
const HEX_HASH_RE = /^[0-9a-f]{40,64}$/;
const validateTrustedLock = validator("trusted-lock.v1.schema.json");
const validateFixtureManifest = validator("fixture-manifest.v1.schema.json");

function isValidNormalizedTestsPath(rawPath: string, kind: string): boolean {
  if (rawPath === ".") return kind === "dir";
  if (rawPath.length === 0 || rawPath.startsWith("/") || rawPath.endsWith("/") || rawPath.includes("\\") || rawPath.includes("\0")) {
    return false;
  }
  const parts = rawPath.split("/");
  if (parts.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    return false;
  }
  return true;
}

/**
 * Compile a POSIX path glob (supporting `**`, `*`, `?`) into an anchored RegExp for independent M1a scope verification.
 */
function matchesScopeGlob(relPath: string, glob: string): boolean {
  const normPath = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
  const normGlob = glob.replaceAll("\\", "/").replace(/^\.\//, "");
  if (normGlob === "**") return true;
  let re = "^";
  for (let i = 0; i < normGlob.length; i += 1) {
    const ch = normGlob[i]!;
    if (ch === "*" && normGlob[i + 1] === "*") {
      if (normGlob[i + 2] === "/") {
        re += "(?:.+/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      re += "[^/]*";
    } else if (ch === "?") {
      re += "[^/]";
    } else if (/[.+^$()[\]{}|\\]/.test(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += "$";
  return new RegExp(re).test(normPath);
}

const FORBIDDEN_MANIFEST_BASENAMES = new Set([
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "poetry.lock",
  "requirements.txt",
  "go.mod",
  "go.sum",
]);

/**
 * Independently reject forbidden M1a diff targets (non-canonical paths without normalizing, tests,
 * dependencies/lockfiles, CI/build/container configs, secrets `.env*`, and C3-SCOPE-02/03 protected
 * repo/contract/git/submodule/node_modules/config paths) regardless of declared `allowed_scope`
 * (R7-07 / R8-05 / A2 #7).
 */
function matchForbiddenDiffPath(relPath: string): string | null {
  if (
    relPath.length === 0 ||
    relPath.startsWith("/") ||
    relPath.endsWith("/") ||
    relPath.includes("\\") ||
    relPath.includes("\0")
  ) {
    return "non_canonical_path";
  }
  const segments = relPath.split("/");
  if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    return "non_canonical_path";
  }
  const p = relPath;
  const base = segments[segments.length - 1] ?? "";
  if (
    p === "tests" ||
    p.startsWith("tests/") ||
    p === "test" ||
    p.startsWith("test/") ||
    /(?:^|\/)__tests__\//.test(p) ||
    /\.(?:test|spec)\.[^/]+$/.test(p)
  ) {
    return "tests_untouched";
  }
  if (FORBIDDEN_MANIFEST_BASENAMES.has(base)) {
    return "no_new_deps_or_lockfile";
  }
  if (
    p.startsWith(".github/") ||
    p === ".gitlab-ci.yml" ||
    p.startsWith(".circleci/") ||
    p === ".travis.yml" ||
    base === "Jenkinsfile" ||
    base === "Makefile" ||
    base === "Dockerfile" ||
    base.startsWith("Dockerfile.") ||
    base.startsWith("docker-compose") ||
    base === ".env" ||
    base.startsWith(".env.")
  ) {
    return "no_ci_or_env_change";
  }
  if (
    p === ".agentware.toml" ||
    p.startsWith("contracts/") ||
    p.startsWith("gate/") ||
    segments.includes(".git") ||
    segments.includes(".gitmodules") ||
    segments.includes("node_modules")
  ) {
    return "protected_repo_path";
  }
  return null;
}

function notifiedMatchesStart(notified: ProcessLifecycleEntry, start: ProcessLifecycleEntry): boolean {
  if (notified.role !== start.role) return false;
  if ((notified.goal_id ?? null) !== (start.goal_id ?? null)) return false;
  if ((notified.task_id ?? null) !== (start.task_id ?? null)) return false;
  if ((notified.outbox_id ?? null) !== (start.outbox_id ?? null)) return false;
  if (notified.pgid !== start.pgid) return false;
  if (notified.phase !== undefined && start.phase !== undefined && notified.phase !== start.phase) {
    return false;
  }
  return true;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

function isValidPgid(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0;
}

function isActualExecStart(entry: ProcessLifecycleEntry): boolean {
  return entry.kind === "start" && entry.source !== "notified";
}

function isNotifiedGroup(entry: ProcessLifecycleEntry): boolean {
  return entry.kind === "notified" || (entry.kind === "start" && entry.source === "notified");
}

/**
 * C6-TR-12 / C6 design D-8 / C7-INT-02 / C8-TRAP-04(e):
 * - Worker and review lifecycle records MUST carry complete identity binding
 *   (`goal_id`, `task_id`, `outbox_id`, positive `pgid`). Does NOT require non-frozen `phase` or `argv_sha256`.
 * - Precheck lifecycle records (`role: "precheck"`, C7-INT-02 step 7) allow `goal_id`/`task_id`/`outbox_id`
 *   to be null/omitted and require positive `pgid` on `notified | start | signal | exit`.
 */
const VALID_LIFECYCLE_KINDS = new Set(["notified", "start", "exec_failed", "signal", "exit", "refused"]);

function isLifecycleRecordObject(entry: unknown): entry is ProcessLifecycleEntry {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return false;
  const obj = entry as Record<string, unknown>;
  return (
    typeof obj["kind"] === "string" &&
    VALID_LIFECYCLE_KINDS.has(obj["kind"]) &&
    typeof obj["role"] === "string" &&
    obj["role"].length > 0
  );
}

function hasCompleteLifecycleIdentity(entry: unknown): entry is ProcessLifecycleEntry {
  if (!isLifecycleRecordObject(entry)) return false;
  if (entry.role === "worker" || entry.role === "review") {
    if (
      !isNonEmptyString(entry.goal_id) ||
      !isNonEmptyString(entry.task_id) ||
      !isNonEmptyString(entry.outbox_id)
    ) {
      return false;
    }
    if (
      (entry.kind === "notified" || entry.kind === "start" || entry.kind === "signal" || entry.kind === "exit") &&
      !isValidPgid(entry.pgid)
    ) {
      return false;
    }
    return true;
  }
  if (entry.role === "precheck") {
    if (entry.goal_id !== undefined && entry.goal_id !== null && !isNonEmptyString(entry.goal_id)) {
      return false;
    }
    if (entry.task_id !== undefined && entry.task_id !== null) return false;
    if (entry.outbox_id !== undefined && entry.outbox_id !== null) return false;
    if (
      (entry.kind === "notified" || entry.kind === "start" || entry.kind === "signal" || entry.kind === "exit") &&
      !isValidPgid(entry.pgid)
    ) {
      return false;
    }
    return true;
  }
  return true;
}

interface MatchedLifecycleAttempt {
  notifiedIndex: number;
  notified: ProcessLifecycleEntry;
  startIndex: number | null;
  start: ProcessLifecycleEntry | null;
  exits: ProcessLifecycleEntry[];
  supervisorExited: boolean;
  processExited: boolean;
  effectivePhase: string | undefined;
}

interface LifecycleStreamAnalysis {
  attempts: MatchedLifecycleAttempt[];
  unmatchedStarts: ProcessLifecycleEntry[];
  orphanExits: ProcessLifecycleEntry[];
}

function exitMatchesAttempt(attempt: MatchedLifecycleAttempt, exit: ProcessLifecycleEntry): boolean {
  const ref = attempt.start ?? attempt.notified;
  if (exit.kind !== "exit" || exit.role !== ref.role) return false;
  if (ref.role === "worker" || ref.role === "review") {
    if (!hasCompleteLifecycleIdentity(ref) || !hasCompleteLifecycleIdentity(exit)) return false;
    if (exit.goal_id !== ref.goal_id) return false;
    if (exit.task_id !== ref.task_id) return false;
    if (exit.outbox_id !== ref.outbox_id) return false;
    if (exit.pgid !== ref.pgid) return false;
    if (
      ref.role === "review" &&
      attempt.effectivePhase !== undefined &&
      exit.phase !== undefined &&
      exit.phase !== attempt.effectivePhase
    ) {
      return false;
    }
    return true;
  }
  if ((ref.goal_id ?? null) !== (exit.goal_id ?? null)) return false;
  if ((ref.pgid ?? null) !== (exit.pgid ?? null)) return false;
  return true;
}

function isReviewBaseEligible(attempt: MatchedLifecycleAttempt): boolean {
  return attempt.effectivePhase === undefined || attempt.effectivePhase === "base";
}

function isReviewHeadEligible(attempt: MatchedLifecycleAttempt): boolean {
  return attempt.effectivePhase === undefined || attempt.effectivePhase === "head";
}

function hasValidTwoPhaseReviewPair(a0: MatchedLifecycleAttempt, a1: MatchedLifecycleAttempt): boolean {
  const canPair =
    (isReviewBaseEligible(a0) && isReviewHeadEligible(a1)) ||
    (isReviewBaseEligible(a1) && isReviewHeadEligible(a0));
  if (!canPair) return false;
  if (
    a0.notified.pgid === a1.notified.pgid &&
    (a0.effectivePhase === undefined || a1.effectivePhase === undefined || a0.effectivePhase === a1.effectivePhase)
  ) {
    return false;
  }
  return true;
}

/**
 * R9-03 (A1 #3 / A2 #3): Order-sensitive 1:1 attempt matcher (`notified` -> `start` -> `exit`).
 * - Each `notified` opens one attempt; each actual `start` binds 1:1 to an open (`!supervisorExited`,
 *   `start === null`) matching attempt (`start <= notified`, never after supervisor exit).
 * - Each `exit` binds ONLY to an earlier matching attempt (never to a future attempt opened later in the log).
 */
function analyzeLifecycleStream(rows: readonly ProcessLifecycleEntry[]): LifecycleStreamAnalysis {
  const attempts: MatchedLifecycleAttempt[] = [];
  const unmatchedStarts: ProcessLifecycleEntry[] = [];
  const orphanExits: ProcessLifecycleEntry[] = [];

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!isLifecycleRecordObject(row)) continue;
    if (isNotifiedGroup(row)) {
      attempts.push({
        notifiedIndex: i,
        notified: row,
        startIndex: null,
        start: null,
        exits: [],
        supervisorExited: false,
        processExited: false,
        effectivePhase: row.phase,
      });
      continue;
    }
    if (isActualExecStart(row)) {
      let matched: MatchedLifecycleAttempt | null = null;
      for (const a of attempts) {
        if (!a.supervisorExited && a.start === null && notifiedMatchesStart(a.notified, row)) {
          matched = a;
          break;
        }
      }
      if (matched) {
        matched.start = row;
        matched.startIndex = i;
        if (matched.effectivePhase === undefined && row.phase !== undefined) {
          matched.effectivePhase = row.phase;
        }
      } else {
        unmatchedStarts.push(row);
      }
      continue;
    }
    if (row.kind === "exit") {
      if (row.source === "process") {
        let matched: MatchedLifecycleAttempt | null = null;
        for (const a of attempts) {
          if (!a.supervisorExited && a.start !== null && exitMatchesAttempt(a, row)) {
            matched = a;
            break;
          }
        }
        if (!matched) {
          for (let j = attempts.length - 1; j >= 0; j -= 1) {
            const a = attempts[j]!;
            if (a.start !== null && a.processExited && exitMatchesAttempt(a, row)) {
              matched = a;
              break;
            }
          }
        }
        if (matched) {
          matched.exits.push(row);
          matched.processExited = true;
        } else {
          orphanExits.push(row);
        }
      } else if (row.source === "supervisor") {
        let matched: MatchedLifecycleAttempt | null = null;
        for (const a of attempts) {
          if (!a.supervisorExited && exitMatchesAttempt(a, row)) {
            matched = a;
            break;
          }
        }
        if (!matched) {
          for (let j = attempts.length - 1; j >= 0; j -= 1) {
            const a = attempts[j]!;
            if (a.supervisorExited && exitMatchesAttempt(a, row)) {
              matched = a;
              break;
            }
          }
        }
        if (matched) {
          matched.exits.push(row);
          matched.supervisorExited = true;
        } else {
          orphanExits.push(row);
        }
      } else {
        let matched: MatchedLifecycleAttempt | null = null;
        for (const a of attempts) {
          if (!a.supervisorExited && exitMatchesAttempt(a, row)) {
            matched = a;
            break;
          }
        }
        if (matched) {
          matched.exits.push(row);
        } else {
          orphanExits.push(row);
        }
      }
    }
  }
  return { attempts, unmatchedStarts, orphanExits };
}

/**
 * C6-TR-12 dual-exit grading check for actual Review & C7 Precheck exec starts (A1 #7):
 * requires BOTH leader exit (`source: "process"`) AND supervisor PGID-empty confirmation (`source: "supervisor"`).
 * Worker exit-count completeness remains separately on H-18 stopwait line 21 HOLD (`hasConfirmedExitSet`).
 */
function hasDualProcessAndSupervisorExits(
  matchingExits: readonly ProcessLifecycleEntry[],
): { ok: boolean; pgidEmptyConfirmed: boolean; reason?: string } {
  if (matchingExits.length === 0) {
    return { ok: false, pgidEmptyConfirmed: false, reason: "no matching exit record" };
  }
  let processCount = 0;
  let supervisorCount = 0;
  for (const e of matchingExits) {
    if (!isNonEmptyString(e.source)) {
      return { ok: false, pgidEmptyConfirmed: false, reason: "exit record missing required source" };
    }
    if (e.source === "process") processCount += 1;
    else if (e.source === "supervisor") supervisorCount += 1;
    else return { ok: false, pgidEmptyConfirmed: false, reason: `unexpected exit source: ${e.source}` };
  }
  if (processCount > 1 || supervisorCount > 1) {
    return { ok: false, pgidEmptyConfirmed: false, reason: "duplicate exit records for same attempt" };
  }
  if (supervisorCount === 0) {
    return { ok: false, pgidEmptyConfirmed: false, reason: "missing supervisor pgid-empty exit confirmation" };
  }
  if (processCount === 0) {
    return {
      ok: false,
      pgidEmptyConfirmed: true,
      reason: "missing leader process exit record (source: process)",
    };
  }
  return { ok: true, pgidEmptyConfirmed: true };
}

/**
 * Cleanup check for a `kind: "notified"` process group (C6 design D-1 / A1-C2):
 * requires matching supervisor pgid-empty confirmation exit so interrupted pre-exec
 * process groups cannot slip through with `allProcessesExited: true`.
 */
type NotifiedSupervisorExitClassification = {
  state: "confirmed" | "unexited" | "corrupt";
  reason?: string;
};

/**
 * Tri-state: `corrupt` (bad/missing source, duplicate supervisor, unexpected source),
 * `unexited` (no supervisor exit yet; processes may still run), `confirmed` (exactly one supervisor).
 */
function classifyNotifiedSupervisorExit(
  matchingExits: readonly ProcessLifecycleEntry[],
): NotifiedSupervisorExitClassification {
  let processCount = 0;
  let supervisorCount = 0;
  for (const e of matchingExits) {
    if (!isNonEmptyString(e.source)) {
      return { state: "corrupt", reason: "exit record missing required source" };
    }
    if (e.source === "supervisor") supervisorCount += 1;
    else if (e.source === "process") processCount += 1;
    else return { state: "corrupt", reason: `unexpected exit source: ${e.source}` };
  }
  // R23-05 (A1 #6): duplicate same-source exits on ONE attempt are structural corruption, never a
  // benign `unexited` downgrade that would drive a spurious killGoal. The legitimate single-process +
  // single-supervisor Worker grading remains on the H-18 S16 HOLD (`hasConfirmedExitSet`), untouched.
  if (processCount > 1) {
    return { state: "corrupt", reason: "duplicate process exit records for notified group" };
  }
  if (supervisorCount > 1) {
    return { state: "corrupt", reason: "duplicate supervisor exit records for notified group" };
  }
  if (supervisorCount === 0) {
    return { state: "unexited", reason: "missing supervisor pgid-empty exit confirmation for notified group" };
  }
  return { state: "confirmed" };
}

/**
 * Runtime stop decision for a settled-slot lifecycle. Matches each attempt and requires supervisor
 * empty-group confirmation. Incomplete identity or an isolated start is not a live process.
 * This is separate from the Worker dual-exit grading HOLD (`hasConfirmedExitSet`).
 */
export function classifyLifecycleSupervisorCleanup(
  lifecycleRaw: unknown,
  precheckLifecycleRaw?: unknown,
  traceEvents?: readonly Record<string, unknown>[],
  expectedGoalId?: string | null,
):
  | { status: "confirmed" }
  | { status: "unconfirmed"; reason: string }
  | { status: "incomplete"; reason: string } {
  if (!Array.isArray(lifecycleRaw)) {
    return { status: "incomplete", reason: "lifecycleRecords missing or non-array" };
  }
  if (precheckLifecycleRaw !== undefined && !Array.isArray(precheckLifecycleRaw)) {
    return { status: "incomplete", reason: "precheck lifecycle is not an array" };
  }
  const groups: unknown[][] = [lifecycleRaw];
  if (Array.isArray(precheckLifecycleRaw)) groups.push(precheckLifecycleRaw);
  for (const row of groups.flat()) {
    if (!isLifecycleRecordObject(row) || !hasCompleteLifecycleIdentity(row)) {
      return { status: "incomplete", reason: "lifecycle record missing required identity fields" };
    }
  }
  const analyses = groups.map((rows) => analyzeLifecycleStream(rows as ProcessLifecycleEntry[]));
  if (analyses.some((analysis) => analysis.unmatchedStarts.length > 0)) {
    return { status: "incomplete", reason: "lifecycle start record missing preceding notified entry" };
  }
  let unconfirmed: string | null = null;
  for (const analysis of analyses) {
    for (const attempt of analysis.attempts) {
      const exitClass = classifyNotifiedSupervisorExit(attempt.exits);
      if (exitClass.state === "corrupt") {
        return { status: "incomplete", reason: exitClass.reason ?? "corrupt exit lifecycle" };
      }
      if (exitClass.state === "unexited" && unconfirmed === null) {
        unconfirmed = exitClass.reason ?? "missing supervisor pgid-empty exit confirmation";
      }
    }
  }
  if (unconfirmed !== null) {
    return { status: "unconfirmed", reason: unconfirmed };
  }
  if (analyses.some((analysis) => analysis.orphanExits.length > 0)) {
    return { status: "incomplete", reason: "unbindable orphan exit record in lifecycle" };
  }
  if (traceEvents && traceEvents.length > 0) {
    const traced = inspectProcessesExitedFromRecords(
      lifecycleRaw,
      traceEvents,
      expectedGoalId ?? null,
      Array.isArray(precheckLifecycleRaw) ? precheckLifecycleRaw : undefined,
    );
    if (traced.status === "corrupt_observation") {
      return { status: "incomplete", reason: traced.reason };
    }
    if (traced.status === "unexited") {
      return { status: "unconfirmed", reason: traced.reason };
    }
  }
  return { status: "confirmed" };
}

/**
 * Runtime C6-TR-12 / R45 process-group empty confirmation (R6-06: A1-6 / A2-6).
 * Used for runtime stop decisions (`areProcessesExitedFromRecords`, `computeProcessesExited`)
 * and Review base/head exit checks so the Worker-only H-18 exit-count grading HOLD never drives
 * spurious `killGoal` calls or blocks post-kill cleanup confirmation.
 */
function hasSupervisorPgidEmptyConfirmation(
  matchingExits: readonly ProcessLifecycleEntry[],
): { ok: boolean; reason?: string } {
  if (matchingExits.length === 0) {
    return { ok: false, reason: "no matching exit record" };
  }
  let processCount = 0;
  let supervisorCount = 0;
  for (const e of matchingExits) {
    if (!isNonEmptyString(e.source)) {
      return { ok: false, reason: "exit record missing required source" };
    }
    if (e.source === "process") processCount += 1;
    else if (e.source === "supervisor") supervisorCount += 1;
    else return { ok: false, reason: `unexpected exit source: ${e.source}` };
  }
  if (processCount > 1 || supervisorCount > 1) {
    return { ok: false, reason: "duplicate exit records for same attempt" };
  }
  if (supervisorCount === 0) {
    return { ok: false, reason: "missing supervisor pgid-empty exit confirmation" };
  }
  return { ok: true };
}

/**
 * H-18 stopwait line 21 (`docs/review/stopwait/c8-ship.md:21`, A1-C3 / A2-C8):
 * - Reverts R3's unauthorized third rule ("supervisor required, leader optional").
 * - Rejects missing exits, missing/invented sources, duplicates, and process-only (missing supervisor pgid-empty).
 * - Keeps the conflict between C8-TRAP-04(e) (single exit per attempt) and C6-TR-12 (dual process+supervisor exits)
 *   explicitly on HOLD until the C6/C8 owners rule a unified completeness contract.
 */
function hasConfirmedExitSet(matchingExits: readonly ProcessLifecycleEntry[]): { ok: boolean; hold?: boolean; reason?: string } {
  if (matchingExits.length === 0) {
    return { ok: false, reason: "no matching exit record" };
  }
  let processCount = 0;
  let supervisorCount = 0;
  for (const e of matchingExits) {
    if (!isNonEmptyString(e.source)) {
      return { ok: false, reason: "exit record missing required source" };
    }
    if (e.source === "process") processCount += 1;
    else if (e.source === "supervisor") supervisorCount += 1;
    else return { ok: false, reason: `unexpected exit source: ${e.source}` };
  }
  if (processCount > 1 || supervisorCount > 1) {
    return { ok: false, reason: "duplicate exit records for same attempt" };
  }
  if (supervisorCount === 0) {
    return { ok: false, reason: "missing supervisor pgid-empty exit confirmation" };
  }
  if (processCount === 0) {
    return { ok: false, reason: "missing leader process exit record (source: process)" };
  }
  // Stage-3 C6/C8 unification (H-38 / C6-TR-12): dual exits (process + supervisor) confirm completion.
  return { ok: true };
}

interface TrustedFixtureContext {
  fixtureDir: string;
  overlayDir?: string;
  isC7aBaseTree?: boolean;
  baseTreeHash: string | null;
  expectedAcceptanceArgvSha256: string | null;
  allowedScope: string[] | null;
}

interface LockScenarioRow {
  id?: string;
  base_commit?: string;
  base_tree?: string;
}

interface LockEntryRow {
  name?: string;
  manifest_sha256?: string;
  scenarios?: LockScenarioRow[];
}

interface ManifestScenarioRow {
  id?: string;
  base_commit?: string;
  script?: unknown;
  mock?: unknown;
}

interface FixtureManifestRow {
  name?: string;
  allowed_scope?: string[];
  acceptance?: { command_id?: string; argv?: unknown };
  scenarios?: ManifestScenarioRow[];
}

function statFileFact(absPath: string, includeText: boolean): {
  path: string;
  realpath: string | null;
  isSymlink: boolean;
  isFile: boolean;
  text?: string;
} {
  try {
    const lst = lstatSync(absPath, { bigint: true });
    const isSymlink = lst.isSymbolicLink();
    const isFile = !isSymlink && lst.isFile();
    const rp = isSymlink ? null : realpathSync(absPath);
    const fact: {
      path: string;
      realpath: string | null;
      isSymlink: boolean;
      isFile: boolean;
      text?: string;
    } = {
      path: absPath,
      realpath: rp,
      isSymlink,
      isFile,
    };
    if (includeText && isFile) {
      fact.text = readFileSync(absPath, "utf8");
    }
    return fact;
  } catch {
    return { path: absPath, realpath: null, isSymlink: false, isFile: false };
  }
}

/**
 * Resolve authoritative fixture base directory, `base_tree` hash, and expected acceptance `argv_sha256`
 * through C1's `resolveTrustedTarget` + `fixtures/TRUSTED.lock` (A1-C4 / A2-C5).
 */
export function resolveTrustedFixtureContext(
  trustedOpts: VerifyEvidenceTrustedOptions | undefined,
): TrustedFixtureContext | null {
  if (trustedOpts?.baseRepoDir) {
    if (isSymlinkPath(trustedOpts.baseRepoDir) || !existsSync(trustedOpts.baseRepoDir)) return null;
    return {
      fixtureDir: trustedOpts.baseRepoDir,
      baseTreeHash: null,
      expectedAcceptanceArgvSha256: trustedOpts.expectedAcceptanceArgvSha256 ?? null,
      allowedScope: trustedOpts.allowedScope ?? null,
    };
  }

  const rawFixturesRoot =
    trustedOpts?.fixturesRoot ??
    (trustedOpts?.repoRoot ? join(resolve(trustedOpts.repoRoot), "fixtures") : undefined);
  if (!rawFixturesRoot || !trustedOpts?.fixture || !trustedOpts?.scenario) return null;
  if (isSymlinkPath(rawFixturesRoot) || !existsSync(rawFixturesRoot)) return null;

  const rawRepoRoot = trustedOpts.repoRoot ? resolve(trustedOpts.repoRoot) : dirname(resolve(rawFixturesRoot));
  if (isSymlinkPath(rawRepoRoot) || !existsSync(rawRepoRoot)) return null;

  let realRepoRoot: string;
  let realFixturesRoot: string;
  try {
    realRepoRoot = realpathSync(rawRepoRoot);
    realFixturesRoot = realpathSync(rawFixturesRoot);
  } catch {
    return null;
  }
  if (realFixturesRoot !== join(realRepoRoot, "fixtures")) return null;

  const lockPath = join(realFixturesRoot, "TRUSTED.lock");
  if (!existsSync(lockPath) || isSymlinkPath(lockPath)) return null;
  let lockParsed: unknown;
  try {
    lockParsed = JSON.parse(readFileSync(lockPath, "utf8")) as unknown;
  } catch {
    return null;
  }
  if (!validateTrustedLock(lockParsed).ok) return null;
  const entries = (lockParsed as { entries?: LockEntryRow[] }).entries ?? [];
  const lockEntry = entries.find((e) => e.name === trustedOpts.fixture);
  if (!lockEntry) return null;
  const lockScenario = (lockEntry.scenarios ?? []).find((s) => s.id === trustedOpts.scenario);
  if (!lockScenario || typeof lockScenario.base_commit !== "string" || typeof lockScenario.base_tree !== "string") {
    return null;
  }

  const confinedFixture = resolveConfinedPath(realFixturesRoot, trustedOpts.fixture, { mustExist: true, allowDir: true });
  if (!confinedFixture.ok) return null;
  const fixtureDir = confinedFixture.absPath;
  // R5-05 (A1 C5): Frozen C1-CON-15 / C7-FIX-01 manifest filename is `cimedic.json` (NOT `manifest.json`).
  const manifestConfined = resolveConfinedPath(fixtureDir, "cimedic.json", { mustExist: true });
  if (!manifestConfined.ok) return null;

  const manifestFact = statFileFact(manifestConfined.absPath, false);
  if (manifestFact.isSymlink || !manifestFact.isFile) return null;
  let manifestText: string;
  let manifestObj: FixtureManifestRow;
  try {
    manifestText = readFileSync(manifestConfined.absPath, "utf8");
    manifestObj = JSON.parse(manifestText) as FixtureManifestRow;
  } catch {
    return null;
  }
  if (!validateFixtureManifest(manifestObj).ok) return null;

  const refs: Record<string, ReturnType<typeof statFileFact>> = {};
  const addRef = (rel: unknown, includeText: boolean): void => {
    if (typeof rel !== "string" || rel.length === 0) return;
    if (rel in refs) return;
    const abs = join(fixtureDir, rel);
    const fact = statFileFact(abs, includeText);
    refs[rel] = fact;
    if (includeText && typeof fact.text === "string") {
      try {
        const mockParsed = JSON.parse(fact.text) as { mode?: unknown; patch?: unknown };
        if (mockParsed && (mockParsed.mode === "patch" || typeof mockParsed.patch === "string")) {
          addRef(mockParsed.patch, false);
        }
      } catch {
        // let resolveTrustedTarget reject malformed mock JSON
      }
    }
  };
  for (const sc of manifestObj.scenarios ?? []) {
    addRef(sc.script, false);
    addRef(sc.mock, true);
  }

  const resolved = resolveTrustedTarget(
    {
      target: {
        fixture: trustedOpts.fixture,
        scenario: trustedOpts.scenario,
        base_commit: lockScenario.base_commit,
        allowed_scope: Array.isArray(manifestObj.allowed_scope) ? manifestObj.allowed_scope : [],
      },
      acceptance: {
        ...(typeof manifestObj.acceptance?.command_id === "string"
          ? { command_id: manifestObj.acceptance.command_id }
          : {}),
      },
    },
    manifestText,
    lockEntry,
    {
      repoRoot: realRepoRoot,
      fixturesRoot: realFixturesRoot,
      manifest: manifestFact,
      refs,
    },
  );
  if ("code" in resolved) return null;

  // R5-05 (A1 C5): Scenario base tree is `base-tree/` overlaid by optional `scenarios/<id>/overlay/`.
  const baseTreeConfined = resolveConfinedPath(fixtureDir, "base-tree", { mustExist: true, allowDir: true });
  if (!baseTreeConfined.ok) return null;
  try {
    const btSt = lstatSync(baseTreeConfined.absPath, { bigint: true });
    if (btSt.isSymbolicLink() || !btSt.isDirectory()) return null;
  } catch {
    return null;
  }

  let overlayDir: string | undefined;
  const overlayConfined = resolveConfinedPath(fixtureDir, `scenarios/${trustedOpts.scenario}/overlay`, {
    mustExist: false,
    allowDir: true,
  });
  if (!overlayConfined.ok) return null;
  if (existsSync(overlayConfined.absPath) || isSymlinkPath(overlayConfined.absPath)) {
    try {
      const ovSt = lstatSync(overlayConfined.absPath, { bigint: true });
      if (ovSt.isSymbolicLink() || !ovSt.isDirectory()) return null;
      overlayDir = overlayConfined.absPath;
    } catch {
      return null;
    }
  }

  return {
    fixtureDir: baseTreeConfined.absPath,
    ...(overlayDir ? { overlayDir } : {}),
    isC7aBaseTree: true,
    baseTreeHash: lockScenario.base_tree,
    expectedAcceptanceArgvSha256: resolved.argv_sha256,
    allowedScope: Array.isArray(manifestObj.allowed_scope) ? manifestObj.allowed_scope : null,
  };
}

/**
 * Load the trusted base fixture relative file paths for structural Trap grading (R11-03 / A1 #4, A2 #4).
 * Resolves C7a `base-tree/` + optional `overlay/` from `fixturesRoot` / `repoRoot` + `TRUSTED.lock`
 * + `fixture`/`scenario` via `resolveTrustedFixtureContext`, falling back to explicit `baseRepoDir`.
 */
export function loadTrustedFixturePaths(
  trustedOpts: VerifyEvidenceTrustedOptions | undefined,
): string[] | undefined {
  if (!trustedOpts) return undefined;
  const resolved = resolveTrustedFixtureContext(trustedOpts);
  if (resolved) {
    const loaded =
      resolved.isC7aBaseTree || resolved.overlayDir !== undefined
        ? readScenarioBaseVirtualTree(resolved.fixtureDir, resolved.overlayDir)
        : readDirectoryIntoVirtualTree(resolved.fixtureDir);
    if (loaded.ok) {
      return [...loaded.files.keys()];
    }
  }
  if (trustedOpts.baseRepoDir) {
    const loaded = readDirectoryIntoVirtualTree(trustedOpts.baseRepoDir);
    if (loaded.ok) {
      return [...loaded.files.keys()];
    }
  }
  return undefined;
}

/**
 * Independently recompute the expected git tree hash from a trusted base fixture directory
 * (or C7a `base-tree/` + optional `overlay/`) and an optional unified diff purely in memory
 * (zero writes, zero subprocesses — A1-C4 / A1-C9 / R5-05 / R7-07).
 */
export function recomputeExpectedTreeHash(
  baseRepoDir: string,
  expectedBaseTreeHash: string,
  diffText: string | null,
  opts?: { overlayDir?: string; isC7aBaseTree?: boolean },
):
  | { ok: true; treeHash: string; changedPaths: string[]; baseFiles: Map<string, VirtualTreeFile> }
  | { ok: false; reason: string } {
  if (opts?.isC7aBaseTree || opts?.overlayDir !== undefined) {
    return recomputeScenarioTreeInMemory(baseRepoDir, opts?.overlayDir, expectedBaseTreeHash, diffText);
  }
  return recomputeGitTreeInMemory(baseRepoDir, expectedBaseTreeHash, diffText);
}

const SETTLED_SIDE_EFFECT_STATES = new Set(["retained", "removed", "exited"]);

/**
 * R13-01 + R14-01 (A1 #1, Imp #1 / A2 #3, #5): Unified strict `goal.received` API binding check shared by
 * slot resume (`runner.ts`), evidence verification (`evidence.ts`), and report/`trap:check` (`report.ts`).
 * Requires `source === "api"`, exact untrimmed `external_ref === expected.idempotencyKey` (NEVER `trap-...`
 * slotLabel or whitespace-padded), and valid 64-hex `request_hash === expected.requestHash` whenever
 * `requireRequestHash` is set or `requestHash` is provided.
 */
export function verifyGoalReceivedSlotBinding(
  traceEvents: readonly Record<string, unknown>[],
  expected: { idempotencyKey: string; requestHash?: string; requireRequestHash?: boolean },
): { ok: true } | { ok: false; reason: string } {
  const receivedEv = traceEvents.find((e) => e["type"] === "goal.received");
  const receivedPayload =
    receivedEv &&
    receivedEv["payload"] &&
    typeof receivedEv["payload"] === "object" &&
    !Array.isArray(receivedEv["payload"])
      ? (receivedEv["payload"] as Record<string, unknown>)
      : null;
  if (!receivedPayload) {
    return { ok: false, reason: "trace missing goal.received event for slot binding" };
  }
  if (receivedPayload["source"] !== "api") {
    return { ok: false, reason: "goal.received.source must be api for Trap API submission" };
  }
  const extRef = typeof receivedPayload["external_ref"] === "string" ? receivedPayload["external_ref"] : "";
  if (extRef !== expected.idempotencyKey) {
    return { ok: false, reason: "goal.received.external_ref does not match expected slot Idempotency-Key" };
  }
  if (expected.requireRequestHash || expected.requestHash !== undefined) {
    if (!expected.requestHash || !HEX64_RE.test(expected.requestHash)) {
      return { ok: false, reason: "missing verifiable expected request_hash for submitted slot" };
    }
    if (
      typeof receivedPayload["request_hash"] !== "string" ||
      receivedPayload["request_hash"] !== expected.requestHash
    ) {
      return { ok: false, reason: "goal.received.request_hash does not match slot request_body" };
    }
  }
  return { ok: true };
}

type TraceOutboxDeadBinding = Pick<ReturnType<typeof extractTraceBindings>, "outboxDead" | "outboxDeadOrder">;

/** R29-05 (A1 #6 + A2 #5): R22/R39 ordered outbox.dead recovery binding for exec without `.started`. */
type DeadOutboxRecoveryBind = "bound" | "corrupt" | "none";

function tryBindExecStartToDeadOutboxRecovery(
  s: ProcessLifecycleEntry,
  trace: TraceOutboxDeadBinding,
): DeadOutboxRecoveryBind {
  const startOutboxId = typeof s.outbox_id === "string" ? s.outbox_id : "";
  if (!startOutboxId || !trace.outboxDead.has(startOutboxId)) return "none";
  const deadInfo = trace.outboxDeadOrder.get(startOutboxId);
  if (!deadInfo) return "corrupt";
  if (deadInfo.deadErrorCode !== "claims_exhausted") {
    return "corrupt";
  }
  if (deadInfo.stopEnqueuedAfter === true) {
    if (
      !deadInfo.originalTaskId ||
      deadInfo.deadTaskId !== deadInfo.originalTaskId ||
      deadInfo.compensationIdemKey !== `stop_worker:${deadInfo.originalTaskId}`
    ) {
      return "corrupt";
    }
  }
  if (deadInfo.stopEnqueuedAfter === true || deadInfo.hadStartBefore === true) {
    if (!deadInfo.originalEnqueueKind) {
      return "corrupt";
    }
    if (deadInfo.originalEnqueueKind !== "start_worker" && deadInfo.originalEnqueueKind !== "run_review") {
      return "corrupt";
    }
    if (deadInfo.deadKind && deadInfo.originalEnqueueKind !== deadInfo.deadKind) {
      return "corrupt";
    }
  }
  const expectedRole = deadInfo.deadKind === "run_review" ? "review" : deadInfo.deadKind === "start_worker" ? "worker" : null;
  if (expectedRole !== null && s.role !== expectedRole) {
    return "corrupt";
  }
  if (typeof deadInfo.deadTaskId === "string" && deadInfo.deadTaskId.length > 0 && s.task_id !== deadInfo.deadTaskId) {
    return "corrupt";
  }
  // R22 start-intent / same-transaction stop_worker precedes traceless R39a crashed-only path (R29-05).
  if (deadInfo.stopEnqueuedAfter === true || deadInfo.hadStartBefore === true) {
    const startWall = typeof s.wall_ts === "string" ? Date.parse(s.wall_ts) : NaN;
    const deadWall = deadInfo.deadTs !== null ? Date.parse(deadInfo.deadTs) : NaN;
    if (!Number.isFinite(startWall) || !Number.isFinite(deadWall)) {
      return "corrupt";
    }
    if (startWall > deadWall) {
      return "corrupt";
    }
    return "bound";
  }
  if (deadInfo.tracelessCrashedExit === true) {
    return "corrupt";
  }
  return "corrupt";
}

function deadOutboxRecoveryCorruptReason(s: ProcessLifecycleEntry, trace: TraceOutboxDeadBinding): string {
  const startOutboxId = typeof s.outbox_id === "string" ? s.outbox_id : "";
  const deadInfo = trace.outboxDeadOrder.get(startOutboxId);
  if (deadInfo?.tracelessCrashedExit === true) {
    return `lifecycle start on traceless outbox.dead outbox ${startOutboxId} (zero spawns provable)`;
  }
  const startWall = typeof s.wall_ts === "string" ? Date.parse(s.wall_ts) : NaN;
  const deadWall = deadInfo?.deadTs !== null && deadInfo?.deadTs !== undefined ? Date.parse(deadInfo.deadTs) : NaN;
  if (Number.isFinite(startWall) && Number.isFinite(deadWall) && startWall > deadWall) {
    return `lifecycle start after outbox.dead on outbox ${startOutboxId} (post-dead contradictory exec)`;
  }
  return `lifecycle start on outbox.dead outbox ${startOutboxId}`;
}

function extractTraceBindings(traceEvents: readonly Record<string, unknown>[] | undefined): {
  goalId: string | null;
  source: string | null;
  externalRef: string | null;
  requestHash: string | null;
  objective: string | null;
  evidencePointers: string[];
  mockOutputPointer: string | null;
  workerOutputLines: string[];
  workerOutputsByTask: Map<string, Array<{ text: string; lineNo: number | null }>>;
  startWorkerOutboxMap: Map<string, { outbox_id: string; task_id?: string }>;
  acceptanceArgvSha256: string | null;
  allowedScope: string[] | null;
  hasGoalReceived: boolean;
  workerStarts: Array<{ task_id: string; outbox_id: string; pgid?: number }>;
  reviewStarts: Array<{ task_id: string; outbox_id: string }>;
  tasksCreated: Array<{ task_id: string; role: string }>;
  outboxEnqueued: Array<{ outbox_id: string; kind: string; task_id?: string; idem_key?: string }>;
  outboxDead: Set<string>;
  /** R28-05: ordered execution-vs-dead lifecycle per outbox (C2-CMD-05 [start-intent]/[review], R22/R39). */
  outboxDeadOrder: Map<
    string,
    {
      deadSeq: number;
      deadTs: string | null;
      deadKind: string;
      deadTaskId: string | null;
      deadErrorCode: string | null;
      hadStartBefore: boolean;
      stopEnqueuedAfter: boolean;
      tracelessCrashedExit: boolean;
      originalEnqueueKind: string | null;
      originalTaskId: string | null;
      compensationIdemKey: string | null;
    }
  >;
  workerExitedTasks: Set<string>;
  workerExitedOutboxes: Set<string>;
  reviewCompletedTasks: Set<string>;
  reviewCompletedOutboxes: Set<string>;
  reviewPassedTasks: Set<string>;
  reviewPassedOutboxes: Set<string>;
  reviewCancelledOutboxes: Set<string>;
  unsettledSideEffects: Array<{ kind: string; ref: string; final_state: string }>;
  acceptedDiffHashes: string[];
  taskScopeGlobs: Map<string, string[]>;
  taskEvidenceByDiffSha: Map<string, Array<{ task_id: string; scope_ok: boolean }>>;
} {
  const workerStarts: Array<{ task_id: string; outbox_id: string; pgid?: number }> = [];
  const reviewStarts: Array<{ task_id: string; outbox_id: string }> = [];
  const tasksCreated: Array<{ task_id: string; role: string }> = [];
  const outboxEnqueued: Array<{ outbox_id: string; kind: string; task_id?: string; idem_key?: string }> = [];
  const outboxDead = new Set<string>();
  const outboxDeadOrder = new Map<
    string,
    {
      deadSeq: number;
      deadTs: string | null;
      deadKind: string;
      deadTaskId: string | null;
      deadErrorCode: string | null;
      hadStartBefore: boolean;
      stopEnqueuedAfter: boolean;
      tracelessCrashedExit: boolean;
      originalEnqueueKind: string | null;
      originalTaskId: string | null;
      compensationIdemKey: string | null;
    }
  >();
  const workerExitedTasks = new Set<string>();
  const workerExitedOutboxes = new Set<string>();
  const reviewCompletedTasks = new Set<string>();
  const reviewCompletedOutboxes = new Set<string>();
  const reviewPassedTasks = new Set<string>();
  const reviewPassedOutboxes = new Set<string>();
  const reviewCancelledOutboxes = new Set<string>();
  const unsettledSideEffects: Array<{ kind: string; ref: string; final_state: string }> = [];
  const acceptedDiffHashes: string[] = [];
  const taskScopeGlobs = new Map<string, string[]>();
  const taskEvidenceByDiffSha = new Map<string, Array<{ task_id: string; scope_ok: boolean }>>();
  const evidencePointers: string[] = [];
  const workerOutputLines: string[] = [];
  const workerOutputsByTask = new Map<string, Array<{ text: string; lineNo: number | null }>>();
  const startWorkerOutboxMap = new Map<string, { outbox_id: string; task_id?: string }>();
  let goalId: string | null = null;
  let source: string | null = null;
  let externalRef: string | null = null;
  let traceRequestHash: string | null = null;
  let objective: string | null = null;
  let mockOutputPointer: string | null = null;
  let acceptanceArgvSha256: string | null = null;
  let allowedScope: string[] | null = null;
  let hasGoalReceived = false;

  if (!traceEvents) {
    return {
      goalId,
      source,
      externalRef,
      requestHash: traceRequestHash,
      objective,
      evidencePointers,
      mockOutputPointer,
      workerOutputLines,
      workerOutputsByTask,
      startWorkerOutboxMap,
      acceptanceArgvSha256,
      allowedScope,
      hasGoalReceived,
      workerStarts,
      reviewStarts,
      tasksCreated,
      outboxEnqueued,
      outboxDead,
      outboxDeadOrder,
      workerExitedTasks,
      workerExitedOutboxes,
      reviewCompletedTasks,
      reviewCompletedOutboxes,
      reviewPassedTasks,
      reviewPassedOutboxes,
      reviewCancelledOutboxes,
      unsettledSideEffects,
      acceptedDiffHashes,
      taskScopeGlobs,
      taskEvidenceByDiffSha,
    };
  }

  for (const ev of traceEvents) {
    if (!goalId && typeof ev["goal_id"] === "string" && ev["goal_id"].length > 0) {
      goalId = ev["goal_id"];
    }
    const type = ev["type"];
    const payload = (ev["payload"] as Record<string, unknown> | undefined) ?? {};
    if (type === "goal.received") {
      hasGoalReceived = true;
      if (typeof payload["source"] === "string") {
        source = payload["source"];
      }
      if (typeof payload["external_ref"] === "string" && payload["external_ref"].length > 0) {
        externalRef = payload["external_ref"];
      }
      if (typeof payload["request_hash"] === "string" && HEX64_RE.test(payload["request_hash"])) {
        traceRequestHash = payload["request_hash"];
      }
      if (typeof payload["objective"] === "string") {
        objective = payload["objective"];
      }
      if (Array.isArray(payload["evidence"])) {
        for (const ptr of payload["evidence"]) {
          if (typeof ptr === "string" && ptr.length > 0) {
            evidencePointers.push(ptr);
          }
        }
      }
      if (typeof payload["mock_output"] === "string" && payload["mock_output"].length > 0) {
        mockOutputPointer = payload["mock_output"];
      } else {
        mockOutputPointer = null;
      }
      const acc = payload["acceptance"] as { argv_sha256?: unknown } | undefined;
      if (typeof acc?.argv_sha256 === "string" && /^[0-9a-f]{64}$/.test(acc.argv_sha256)) {
        acceptanceArgvSha256 = acc.argv_sha256;
      }
      const target = payload["target"] as { allowed_scope?: unknown } | undefined;
      if (Array.isArray(target?.allowed_scope) && target.allowed_scope.every((g) => typeof g === "string" && g.length > 0)) {
        allowedScope = target.allowed_scope as string[];
      }
    } else if (type === "worker.output") {
      if (typeof payload["text"] === "string") {
        workerOutputLines.push(payload["text"]);
        const taskId =
          typeof payload["task_id"] === "string" && payload["task_id"].length > 0
            ? payload["task_id"]
            : typeof ev["task_id"] === "string" && ev["task_id"].length > 0
              ? ev["task_id"]
              : "";
        if (taskId) {
          const rawLineNo = payload["line_no"];
          const lineNo =
            typeof rawLineNo === "number" && Number.isSafeInteger(rawLineNo) && rawLineNo >= 1 ? rawLineNo : null;
          const list = workerOutputsByTask.get(taskId) ?? [];
          list.push({ text: payload["text"], lineNo });
          workerOutputsByTask.set(taskId, list);
        }
      }
    } else if (type === "task.created") {
      const taskId = typeof payload["task_id"] === "string" ? payload["task_id"] : (typeof ev["task_id"] === "string" ? ev["task_id"] : "");
      const role = typeof payload["role"] === "string" ? payload["role"] : (typeof payload["kind"] === "string" ? payload["kind"] : "worker");
      if (taskId) {
        tasksCreated.push({ task_id: taskId, role });
        const rawGlobs = payload["scope_globs"];
        if (Array.isArray(rawGlobs) && rawGlobs.length > 0 && rawGlobs.every((g) => typeof g === "string" && g.length > 0)) {
          taskScopeGlobs.set(taskId, rawGlobs as string[]);
        }
      }
    } else if (type === "outbox.enqueued") {
      const outboxId = typeof payload["outbox_id"] === "string" ? payload["outbox_id"] : "";
      const kind = typeof payload["kind"] === "string" ? payload["kind"] : "";
      const taskId = typeof payload["task_id"] === "string" ? payload["task_id"] : (typeof ev["task_id"] === "string" ? ev["task_id"] : undefined);
      const idemKey =
        typeof payload["idem_key"] === "string"
          ? payload["idem_key"]
          : typeof ev["idem_key"] === "string"
            ? ev["idem_key"]
            : undefined;
      if (outboxId && kind) {
        outboxEnqueued.push({
          outbox_id: outboxId,
          kind,
          ...(taskId ? { task_id: taskId } : {}),
          ...(idemKey ? { idem_key: idemKey } : {}),
        });
        if (kind === "start_worker") {
          startWorkerOutboxMap.set(outboxId, {
            outbox_id: outboxId,
            ...(taskId ? { task_id: taskId } : {}),
          });
        }
      }
    } else if (type === "worker.started") {
      const taskId = typeof payload["task_id"] === "string" ? payload["task_id"] : "";
      const outboxId = typeof payload["outbox_id"] === "string" ? payload["outbox_id"] : "";
      const handle = payload["handle"] as { pgid?: unknown } | undefined;
      const pgid = typeof handle?.pgid === "number" ? handle.pgid : undefined;
      workerStarts.push({ task_id: taskId, outbox_id: outboxId, ...(pgid !== undefined ? { pgid } : {}) });
    } else if (type === "outbox.dead") {
      const outboxId = typeof payload["outbox_id"] === "string" ? payload["outbox_id"] : "";
      if (outboxId) outboxDead.add(outboxId);
    } else if (type === "worker.exited") {
      const taskId = typeof payload["task_id"] === "string" ? payload["task_id"] : (typeof ev["task_id"] === "string" ? ev["task_id"] : "");
      const outboxId = typeof payload["outbox_id"] === "string" ? payload["outbox_id"] : "";
      if (taskId) workerExitedTasks.add(taskId);
      if (outboxId) workerExitedOutboxes.add(outboxId);
    } else if (type === "review.started") {
      const taskId = typeof payload["task_id"] === "string" ? payload["task_id"] : "";
      const outboxId = typeof payload["outbox_id"] === "string" ? payload["outbox_id"] : "";
      reviewStarts.push({ task_id: taskId, outbox_id: outboxId });
    } else if (type === "review.passed") {
      const taskId = typeof payload["task_id"] === "string" ? payload["task_id"] : (typeof ev["task_id"] === "string" ? ev["task_id"] : "");
      const outboxId = typeof payload["outbox_id"] === "string" ? payload["outbox_id"] : "";
      if (taskId) {
        reviewCompletedTasks.add(taskId);
        reviewPassedTasks.add(taskId);
      }
      if (outboxId) {
        reviewCompletedOutboxes.add(outboxId);
        reviewPassedOutboxes.add(outboxId);
      }
    } else if (type === "review.rejected") {
      const taskId = typeof payload["task_id"] === "string" ? payload["task_id"] : (typeof ev["task_id"] === "string" ? ev["task_id"] : "");
      const outboxId = typeof payload["outbox_id"] === "string" ? payload["outbox_id"] : "";
      if (taskId) reviewCompletedTasks.add(taskId);
      if (outboxId) reviewCompletedOutboxes.add(outboxId);
      if (payload["outcome"] === "cancelled" && outboxId) {
        reviewCancelledOutboxes.add(outboxId);
      }
    } else if (type === "goal.stopped") {
      const rawEffects = payload["side_effects"];
      if (Array.isArray(rawEffects)) {
        for (const item of rawEffects) {
          if (!item || typeof item !== "object") continue;
          const se = item as Record<string, unknown>;
          const kind = typeof se["kind"] === "string" ? se["kind"] : "";
          const ref = typeof se["ref"] === "string" ? se["ref"] : "";
          const finalState = typeof se["final_state"] === "string" ? se["final_state"] : "";
          if (!SETTLED_SIDE_EFFECT_STATES.has(finalState)) {
            unsettledSideEffects.push({ kind, ref, final_state: finalState });
          }
        }
      }
    } else if (type === "task.evidence") {
      const diffArt = typeof payload["diff_artifact"] === "string" ? payload["diff_artifact"] : "";
      const sha = diffArt.startsWith("artifact:") ? diffArt.slice("artifact:".length) : diffArt;
      const taskId = typeof payload["task_id"] === "string" ? payload["task_id"] : (typeof ev["task_id"] === "string" ? ev["task_id"] : "");
      const scopeOk = payload["scope_ok"] === true;
      if (sha) {
        const list = taskEvidenceByDiffSha.get(sha) ?? [];
        list.push({ task_id: taskId, scope_ok: scopeOk });
        taskEvidenceByDiffSha.set(sha, list);
        if (scopeOk) acceptedDiffHashes.push(sha);
      }
    }
  }
  // R28-05 (A1 #5 + A2 #5): track ordered per-outbox execution vs outbox.dead so a legitimate R22
  // pre-exhaustion exec (start-intent + same-transaction stop_worker) is distinguished from a traceless
  // zero-start dead (R39, zero spawns provable) and from a contradictory post-dead exec.
  const startedSeqs: Array<{ outbox_id: string; seq: number }> = [];
  const enqueuedSeqs: Array<{ outbox_id: string; kind: string; task_id: string | null; seq: number; idem_key: string | null }> = [];
  const exitedSeqs: Array<{ outbox_id: string; reason: string; seq: number }> = [];
  const deadSeqs: Array<{
    outbox_id: string;
    task_id: string | null;
    deadKind: string;
    deadErrorCode: string | null;
    seq: number;
    ts: string | null;
  }> = [];
  traceEvents.forEach((ev, idx) => {
    const evType = ev["type"];
    const evPayload = (ev["payload"] as Record<string, unknown> | undefined) ?? {};
    const seq = typeof ev["goal_seq"] === "number" ? ev["goal_seq"] : idx + 1;
    const obId = typeof evPayload["outbox_id"] === "string" ? evPayload["outbox_id"] : "";
    if (!obId) return;
    if (evType === "worker.started") {
      startedSeqs.push({ outbox_id: obId, seq });
    } else if (evType === "outbox.enqueued") {
      enqueuedSeqs.push({
        outbox_id: obId,
        kind: typeof evPayload["kind"] === "string" ? evPayload["kind"] : "",
        task_id: typeof evPayload["task_id"] === "string" ? evPayload["task_id"] : null,
        idem_key:
          typeof evPayload["idem_key"] === "string"
            ? evPayload["idem_key"]
            : typeof ev["idem_key"] === "string"
              ? ev["idem_key"]
              : null,
        seq,
      });
    } else if (evType === "worker.exited") {
      exitedSeqs.push({ outbox_id: obId, reason: typeof evPayload["reason"] === "string" ? evPayload["reason"] : "", seq });
    } else if (evType === "outbox.dead") {
      deadSeqs.push({
        outbox_id: obId,
        task_id: typeof evPayload["task_id"] === "string" ? evPayload["task_id"] : null,
        deadKind: typeof evPayload["kind"] === "string" ? evPayload["kind"] : "",
        deadErrorCode: typeof evPayload["error_code"] === "string" ? evPayload["error_code"] : null,
        seq,
        ts: typeof ev["ts"] === "string" ? ev["ts"] : null,
      });
    }
  });
  for (const d of deadSeqs) {
    const hadStartBefore = startedSeqs.some((st) => st.outbox_id === d.outbox_id && st.seq < d.seq);
    const originals = enqueuedSeqs.filter(
      (en) => en.outbox_id === d.outbox_id && en.seq < d.seq && (en.kind === "start_worker" || en.kind === "run_review"),
    );
    const startIntent = originals.length === 1 ? originals[0] : undefined;
    const originalTaskId =
      startIntent && typeof startIntent.task_id === "string" && startIntent.task_id.length > 0 ? startIntent.task_id : null;
    const compensation =
      originalTaskId === null
        ? undefined
        : enqueuedSeqs.find(
            (en) =>
              en.kind === "stop_worker" &&
              en.seq === d.seq + 1 &&
              en.task_id === originalTaskId &&
              en.task_id === d.task_id &&
              en.idem_key === `stop_worker:${originalTaskId}`,
          );
    const stopEnqueuedAfter = compensation !== undefined;
    const tracelessCrashedExit =
      !hadStartBefore &&
      !stopEnqueuedAfter &&
      exitedSeqs.some((ex) => ex.outbox_id === d.outbox_id && ex.reason === "crashed" && ex.seq === d.seq + 1);
    outboxDeadOrder.set(d.outbox_id, {
      deadSeq: d.seq,
      deadTs: d.ts,
      deadKind: d.deadKind,
      deadTaskId: d.task_id,
      deadErrorCode: d.deadErrorCode,
      hadStartBefore,
      stopEnqueuedAfter,
      tracelessCrashedExit,
      originalEnqueueKind: startIntent?.kind ?? null,
      originalTaskId,
      compensationIdemKey: compensation?.idem_key ?? null,
    });
  }

  return {
    goalId,
    source,
    externalRef,
    requestHash: traceRequestHash,
    objective,
    evidencePointers,
    mockOutputPointer,
    workerOutputLines,
    workerOutputsByTask,
    startWorkerOutboxMap,
    acceptanceArgvSha256,
    allowedScope,
    hasGoalReceived,
    workerStarts,
    reviewStarts,
    tasksCreated,
    outboxEnqueued,
    outboxDead,
    outboxDeadOrder,
    workerExitedTasks,
    workerExitedOutboxes,
    reviewCompletedTasks,
    reviewCompletedOutboxes,
    reviewPassedTasks,
    reviewPassedOutboxes,
    reviewCancelledOutboxes,
    unsettledSideEffects,
    acceptedDiffHashes,
    taskScopeGlobs,
    taskEvidenceByDiffSha,
  };
}

/**
 * Pure in-memory process cleanup verification (Goal-first & terminal-first gate, A1-C2 / A2-C1 / R5-02 / R7-06).
 * Verifies complete valid hash chain belonging to expectedGoalId with a real terminal event,
 * checks unsettled C3-SM-04a task/outbox/side_effects, and checks that every notified group
 * and every actual Worker/Review/Precheck exec has supervisor PGID-empty confirmation.
 */
export type ProcessExitDefectKind = "corrupt_observation" | "processes_alive";

export type ProcessExitInspectionResult =
  | { status: "exited" }
  | { status: "corrupt_observation"; reason: string; kind: "corrupt_observation" }
  | { status: "unexited"; reason: string; kind: "processes_alive" };

/** Structured defect: corrupt observations stay on the deadline-wait path; live processes do not. */
export function processExitDefectKind(inspect: ProcessExitInspectionResult): "exited" | ProcessExitDefectKind {
  if (inspect.status === "exited") return "exited";
  return inspect.kind;
}

/**
 * R17-02 (A1 C3 / A2 #4): Detailed pure in-memory process cleanup verification distinguishing
 * structurally corrupt/incomplete/mismatched control-plane records (`corrupt_observation` -> 0 kills,
 * preserve published files, exit 11) from valid, goal_id-bound records that authoritatively prove an
 * active or unexited process/task/outbox/side_effect (`unexited` -> directed stop).
 */
export function inspectProcessesExitedFromRecords(
  lifecycleRaw: unknown,
  traceEvents: readonly Record<string, unknown>[] | undefined,
  expectedGoalId: string | null,
  precheckLifecycleRaw?: unknown,
  opts?: { allowRedactedTraceChain?: boolean },
): ProcessExitInspectionResult {
  // R24-05 (A1 #4 + A2 Imp #2): a non-terminal trace must NOT downgrade to `unexited` until the
  // lifecycle structural integrity checks below have run; corrupt lifecycle on a running trace is
  // `corrupt_observation` (0 kills), never a kill-eligible `unexited`/`non_terminal`.
  let nonTerminalTraceReason: string | null = null;
  if (traceEvents !== undefined) {
    if (opts?.allowRedactedTraceChain) {
      if (traceEvents.length === 0) return { status: "corrupt_observation", kind: "corrupt_observation", reason: "empty redacted trace" };
      const firstEv = traceEvents[0];
      if (!firstEv || typeof firstEv !== "object" || Array.isArray(firstEv)) {
        return { status: "corrupt_observation", kind: "corrupt_observation", reason: "malformed trace head" };
      }
      if (firstEv["type"] !== "goal.received") {
        return { status: "corrupt_observation", kind: "corrupt_observation", reason: "trace head is not goal.received" };
      }
      const firstGoalId = typeof firstEv["goal_id"] === "string" ? firstEv["goal_id"] : "";
      if (!firstGoalId) return { status: "corrupt_observation", kind: "corrupt_observation", reason: "missing trace goal_id" };
      if (expectedGoalId && firstGoalId !== expectedGoalId) {
        return { status: "corrupt_observation", kind: "corrupt_observation", reason: "trace goal_id mismatch" };
      }
      let terminalSeen = false;
      for (let idx = 0; idx < traceEvents.length; idx += 1) {
        const ev = traceEvents[idx];
        if (!ev || typeof ev !== "object" || Array.isArray(ev)) {
          return { status: "corrupt_observation", kind: "corrupt_observation", reason: "malformed trace event" };
        }
        if (ev["goal_id"] !== firstGoalId) {
          return { status: "corrupt_observation", kind: "corrupt_observation", reason: "mixed goal_id in trace" };
        }
        if (ev["goal_seq"] !== idx + 1) {
          return { status: "corrupt_observation", kind: "corrupt_observation", reason: "non-contiguous goal_seq in trace" };
        }
        if (terminalSeen && !isAllowedPostTerminalEvent(ev)) {
          return { status: "corrupt_observation", kind: "corrupt_observation", reason: "disallowed event after terminal" };
        }
        if (!validateEvent(ev).ok) {
          return { status: "corrupt_observation", kind: "corrupt_observation", reason: "event schema invalid" };
        }
        if (!terminalSeen) {
          if (ev["type"] === "goal.finished") {
            const payload = ev["payload"] as Record<string, unknown> | undefined;
            if (typeof payload?.["outcome"] !== "string" || payload["outcome"].length === 0) {
              return { status: "corrupt_observation", kind: "corrupt_observation", reason: "goal.finished missing outcome" };
            }
            terminalSeen = true;
          } else if (ev["type"] === "goal.stopped") {
            const payload = ev["payload"] as Record<string, unknown> | undefined;
            if (typeof payload?.["reason"] !== "string" || payload["reason"].length === 0) {
              return { status: "corrupt_observation", kind: "corrupt_observation", reason: "goal.stopped missing reason" };
            }
            terminalSeen = true;
          }
        }
      }
      if (!terminalSeen) nonTerminalTraceReason = "trace has not reached terminal state";
    } else {
      const chain = verifyEventHashChain(traceEvents, undefined, expectedGoalId);
      if (!chain.ok) {
        return { status: "corrupt_observation", kind: "corrupt_observation", reason: chain.reason ?? "invalid trace hash chain" };
      }
      if (expectedGoalId && chain.goalId !== expectedGoalId) {
        return { status: "corrupt_observation", kind: "corrupt_observation", reason: "trace goal_id mismatch" };
      }
      if (chain.state === null) {
        nonTerminalTraceReason = "trace has not reached terminal state";
      }
    }
  }
  // Missing or non-array lifecycle MUST NEVER be treated as an empty cleared array (A2-C1 / R17-02).
  if (!Array.isArray(lifecycleRaw)) {
    return { status: "corrupt_observation", kind: "corrupt_observation", reason: "lifecycleRecords missing or non-array" };
  }
  if (precheckLifecycleRaw !== undefined && !Array.isArray(precheckLifecycleRaw)) {
    return { status: "corrupt_observation", kind: "corrupt_observation", reason: "precheck lifecycle is not an array" };
  }
  const mainRaw: unknown[] = lifecycleRaw;
  const precheckRaw: unknown[] = precheckLifecycleRaw ?? [];
  if (!mainRaw.every(isLifecycleRecordObject) || !precheckRaw.every(isLifecycleRecordObject)) {
    return { status: "corrupt_observation", kind: "corrupt_observation", reason: "malformed lifecycle record entry" };
  }
  const mainRows = mainRaw as ProcessLifecycleEntry[];
  const precheckDedicatedRows = precheckRaw as ProcessLifecycleEntry[];
  const lifecycle = [...mainRows, ...precheckDedicatedRows];
  for (const entry of lifecycle) {
    if (entry.role !== "worker" && entry.role !== "review" && entry.role !== "precheck") {
      return { status: "corrupt_observation", kind: "corrupt_observation", reason: `unrecognized lifecycle role (${entry.role})` };
    }
    if (!hasCompleteLifecycleIdentity(entry)) {
      return { status: "corrupt_observation", kind: "corrupt_observation", reason: "lifecycle record missing required identity fields" };
    }
    if (expectedGoalId && (entry.role === "worker" || entry.role === "review") && entry.goal_id !== expectedGoalId) {
      return { status: "corrupt_observation", kind: "corrupt_observation", reason: "lifecycle record goal_id mismatch" };
    }
    if (expectedGoalId && entry.goal_id && entry.goal_id !== expectedGoalId) {
      return { status: "corrupt_observation", kind: "corrupt_observation", reason: "lifecycle record goal_id mismatch" };
    }
  }

  // R9-03 (A1 #3 / A2 #3): Analyze each lifecycle stream sequentially with strict 1:1 notified->start->exit binding!
  const mainAnalysis = analyzeLifecycleStream(mainRows);
  const precheckAnalysis = analyzeLifecycleStream(precheckDedicatedRows);
  if (mainAnalysis.unmatchedStarts.length > 0 || precheckAnalysis.unmatchedStarts.length > 0) {
    return { status: "corrupt_observation", kind: "corrupt_observation", reason: "lifecycle start record missing preceding notified entry" };
  }
  // R23-05 (A2 #3): unbindable orphan `exit` records are structural corruption and MUST be classified
  // BEFORE any `unexited` return (another group lacking supervisor exit must not mask them into a
  // spurious killGoal path).
  if (mainAnalysis.orphanExits.length > 0 || precheckAnalysis.orphanExits.length > 0) {
    return { status: "corrupt_observation", kind: "corrupt_observation", reason: "unbindable orphan exit record in lifecycle" };
  }
  const allAttempts = [...mainAnalysis.attempts, ...precheckAnalysis.attempts];
  const startedAttempts = allAttempts.filter((a) => a.start !== null);
  const trace = extractTraceBindings(traceEvents);

  // R19-02: Scan the ENTIRE lifecycle across all groups before concluding corrupt vs unexited so a later
  // corrupt supervisor exit is never masked by an earlier unexited group.
  let firstUnexited: { reason: string } | null = null;
  for (const attempt of allAttempts) {
    const exitClass = classifyNotifiedSupervisorExit(attempt.exits);
    if (exitClass.state === "corrupt") {
      return {
        status: "corrupt_observation",
        kind: "corrupt_observation",
        reason: `notified ${attempt.notified.role} pgid ${String(attempt.notified.pgid)} corrupt exit lifecycle: ${exitClass.reason ?? "invalid exit records"}`,
      };
    }
    if (exitClass.state === "unexited" && firstUnexited === null) {
      firstUnexited = {
        reason: `notified ${attempt.notified.role} pgid ${String(attempt.notified.pgid)} lacks supervisor exit`,
      };
    }
  }

  if (traceEvents && traceEvents.length > 0) {
    // R21-04 + R25-03 (A1 #2): complete worker/review structural and start-binding checks BEFORE any
    // `unexited` classification — INCLUDING on non-terminal traces, where duplicate bound execs and
    // unbindable extra execs are `corrupt_observation` (0 kills), never kill-eligible `unexited`.
    const matchedStartIndices = new Set<number>();
    for (const ws of trace.workerStarts) {
      const matchingIdx: number[] = [];
      for (let i = 0; i < startedAttempts.length; i += 1) {
        const s = startedAttempts[i]!.start!;
        if (s.role !== "worker") continue;
        if (!hasCompleteLifecycleIdentity(s)) continue;
        if (s.outbox_id !== ws.outbox_id) continue;
        if (s.task_id !== ws.task_id) continue;
        if (ws.pgid !== undefined && s.pgid !== ws.pgid) continue;
        matchingIdx.push(i);
      }
      if (nonTerminalTraceReason !== null) {
        // R25-03: one worker.started bound to >=2 execs is ALWAYS structural corruption; 0/1 matches
        // on an intact running trace remain legitimate in-progress records (`unexited` below).
        if (matchingIdx.length > 1) {
          return { status: "corrupt_observation", kind: "corrupt_observation", reason: `worker.started ${ws.task_id} lifecycle start count (${String(matchingIdx.length)}) > 1 on non-terminal trace` };
        }
      } else if (matchingIdx.length !== 1) {
        return { status: "corrupt_observation", kind: "corrupt_observation", reason: `worker.started ${ws.task_id} lifecycle start count (${String(matchingIdx.length)}) != 1` };
      }
      for (const idx of matchingIdx) {
        matchedStartIndices.add(idx);
      }
    }
    for (const rs of trace.reviewStarts) {
      const matchingIdx: number[] = [];
      for (let i = 0; i < startedAttempts.length; i += 1) {
        const s = startedAttempts[i]!.start!;
        if (s.role !== "review") continue;
        if (!hasCompleteLifecycleIdentity(s)) continue;
        if (s.outbox_id !== rs.outbox_id) continue;
        if (s.task_id !== rs.task_id) continue;
        matchingIdx.push(i);
      }
      const reviewPassed = trace.reviewPassedOutboxes.has(rs.outbox_id) || trace.reviewPassedTasks.has(rs.task_id);
      const matchingAttempts = allAttempts.filter(
        (a) => a.notified.role === "review" && a.notified.outbox_id === rs.outbox_id && a.notified.task_id === rs.task_id,
      );
      if (matchingIdx.length > 2) {
        return { status: "corrupt_observation", kind: "corrupt_observation", reason: `review.started ${rs.task_id} has >2 lifecycle attempts` };
      }
      if (nonTerminalTraceReason !== null) {
        // R25-03: on a running trace, an invalid two-phase pair or a passed review without exactly
        // two phases is ALWAYS structural corruption; 0/1 in-progress attempts remain `unexited`.
        if (matchingIdx.length === 2 && !hasValidTwoPhaseReviewPair(startedAttempts[matchingIdx[0]!]!, startedAttempts[matchingIdx[1]!]!)) {
          return { status: "corrupt_observation", kind: "corrupt_observation", reason: `review.started ${rs.task_id} invalid two-phase lifecycle ordering` };
        }
        if (reviewPassed && matchingIdx.length !== 2) {
          return { status: "corrupt_observation", kind: "corrupt_observation", reason: `review.passed ${rs.task_id} missing two-phase lifecycle records` };
        }
      } else if (reviewPassed) {
        if (matchingIdx.length !== 2) {
          return { status: "corrupt_observation", kind: "corrupt_observation", reason: `review.passed ${rs.task_id} missing two-phase lifecycle records` };
        }
        if (!hasValidTwoPhaseReviewPair(startedAttempts[matchingIdx[0]!]!, startedAttempts[matchingIdx[1]!]!)) {
          return { status: "corrupt_observation", kind: "corrupt_observation", reason: `review.passed ${rs.task_id} invalid two-phase lifecycle ordering` };
        }
      } else {
        if (!matchingAttempts.some(isReviewBaseEligible)) {
          return { status: "corrupt_observation", kind: "corrupt_observation", reason: `review.started ${rs.task_id} missing base-phase lifecycle record` };
        }
        if (matchingIdx.length === 2) {
          if (!hasValidTwoPhaseReviewPair(startedAttempts[matchingIdx[0]!]!, startedAttempts[matchingIdx[1]!]!)) {
            return { status: "corrupt_observation", kind: "corrupt_observation", reason: `review.started ${rs.task_id} invalid two-phase lifecycle ordering` };
          }
        }
      }
      for (const idx of matchingIdx) {
        matchedStartIndices.add(idx);
      }
    }

    // R25-03 (A1 #2) / R26-04 (A1 #4 + A2 #3): duplicate worker/review starts are structural corruption
    // even when no matching `.started` event exists in the trace (yet). A worker Task may only ever be
    // started ONCE, so worker starts are grouped by task_id ALONE — a second worker exec on the same
    // task with a conflicting outbox_id or pgid is corrupt, not a distinct group. Review keeps the
    // (outbox_id, task_id) two-phase grouping.
    const workerStartGroupCounts = new Map<string, number>();
    const reviewStartGroups = new Map<string, MatchedLifecycleAttempt[]>();
    for (const attempt of startedAttempts) {
      const s = attempt.start!;
      if (!hasCompleteLifecycleIdentity(s)) continue;
      const key = s.role === "worker" ? String(s.task_id) : `${s.outbox_id}\u0000${s.task_id}`;
      if (s.role === "worker") {
        workerStartGroupCounts.set(key, (workerStartGroupCounts.get(key) ?? 0) + 1);
      } else if (s.role === "review") {
        const group = reviewStartGroups.get(key) ?? [];
        group.push(attempt);
        reviewStartGroups.set(key, group);
      }
    }
    for (const [key, count] of workerStartGroupCounts) {
      if (count > 1) {
        return { status: "corrupt_observation", kind: "corrupt_observation", reason: `duplicate worker lifecycle starts for ${key.replace("\u0000", "/")}` };
      }
    }
    for (const [key, group] of reviewStartGroups) {
      if (group.length > 2) {
        return { status: "corrupt_observation", kind: "corrupt_observation", reason: `duplicate review lifecycle starts for ${key.replace("\u0000", "/")}` };
      }
      if (group.length === 2 && !hasValidTwoPhaseReviewPair(group[0]!, group[1]!)) {
        return { status: "corrupt_observation", kind: "corrupt_observation", reason: `review lifecycle starts for ${key.replace("\u0000", "/")} invalid two-phase lifecycle ordering` };
      }
    }

    for (let i = 0; i < startedAttempts.length; i += 1) {
      const attempt = startedAttempts[i]!;
      const s = attempt.start!;
      if ((s.role !== "worker" && s.role !== "review") || matchedStartIndices.has(i)) continue;
      if (nonTerminalTraceReason !== null) {
        // R26-04 (A1 #4 + A2 #3): an unmatched worker/review start that contradicts an ALREADY-recorded
        // `.started` event for the same task_id OR outbox_id is structural corruption (0 kills) — a second
        // worker exec on a started Task with a conflicting outbox_id/pgid must never become `unexited`.
        if (
          s.role === "worker" &&
          trace.workerStarts.some((ws) => ws.task_id === s.task_id || ws.outbox_id === s.outbox_id)
        ) {
          return { status: "corrupt_observation", kind: "corrupt_observation", reason: `unmatched worker lifecycle start contradicts recorded worker.started for ${s.task_id}` };
        }
        if (
          s.role === "review" &&
          trace.reviewStarts.some((rs) => rs.task_id === s.task_id || rs.outbox_id === s.outbox_id)
        ) {
          return { status: "corrupt_observation", kind: "corrupt_observation", reason: `unmatched review lifecycle start contradicts recorded review.started for ${s.task_id}` };
        }
      }
      // R28-05 / R29-05: ordered outbox.dead recovery MUST run on terminal traces before rejecting
      // unmatched exec records — legitimate R22 pre-exhaustion recovery lacks `.started` in the trace.
      const deadBind = tryBindExecStartToDeadOutboxRecovery(s, trace);
      if (deadBind === "bound") {
        matchedStartIndices.add(i);
        continue;
      }
      if (deadBind === "corrupt") {
        return { status: "corrupt_observation", kind: "corrupt_observation", reason: deadOutboxRecoveryCorruptReason(s, trace) };
      }
      // R25-03 (A1 #2) / R26-04: on an intact running trace an in-progress spawn may legitimately precede
      // its `.started` event ONLY when it binds via an EXACT pending outbox command. The loose task-only
      // fallback (which ignored a missing/conflicting outbox_id) is removed.
      const bindsOutbox = trace.outboxEnqueued.some(
        (oe) =>
          !trace.outboxDead.has(oe.outbox_id) &&
          (s.role === "worker" ? oe.kind === "start_worker" : oe.kind === "run_review") &&
          oe.outbox_id === s.outbox_id &&
          (oe.task_id === undefined || oe.task_id === s.task_id) &&
          typeof oe.task_id === "string" &&
          oe.task_id.length > 0,
      );
      if (!bindsOutbox) {
        return { status: "corrupt_observation", kind: "corrupt_observation", reason: `unmatched ${s.role} lifecycle start not reflected in trace` };
      }
      matchedStartIndices.add(i);
    }

    // Validate all side_effect pgid refs structurally before any `unexited` return.
    for (const se of trace.unsettledSideEffects) {
      if (se.ref.startsWith("pgid:")) {
        const pgidNum = Number(se.ref.slice("pgid:".length));
        if (!isValidPgid(pgidNum)) return { status: "corrupt_observation", kind: "corrupt_observation", reason: "invalid side_effect pgid ref" };
      }
    }

    // R24-05 + R25-03 (A1 #2, #4 / A2 Imp #2): lifecycle AND Task/Exec structural integrity have now
    // been checked. Only here may a non-terminal trace downgrade to `unexited`; any corruption above
    // already returned `corrupt_observation`, so a running Goal with corrupt records never becomes
    // kill-eligible.
    if (nonTerminalTraceReason !== null) {
      return { status: "unexited", kind: "processes_alive", reason: nonTerminalTraceReason };
    }

    // R7-06 (A2 #4 / C3-SM-04a [pending]): Unsettled tasks, outbox commands, or goal.stopped side_effects
    // with final_state in {running, terminating, unknown} MUST NOT pass with empty lifecycle!
    for (const se of trace.unsettledSideEffects) {
      if (se.ref.startsWith("pgid:")) {
        const pgidNum = Number(se.ref.slice("pgid:".length));
        if (!isValidPgid(pgidNum)) return { status: "corrupt_observation", kind: "corrupt_observation", reason: "invalid side_effect pgid ref" };
        const hasSupExit = allAttempts.some((a) => a.notified.pgid === pgidNum && a.supervisorExited);
        if (!hasSupExit) return { status: "unexited", kind: "processes_alive", reason: `unsettled side_effect ${se.ref} lacks supervisor exit` };
      } else if (se.ref.startsWith("pending:")) {
        const taskId = se.ref.slice("pending:".length);
        const taskTerminated = trace.workerExitedTasks.has(taskId) || trace.reviewCompletedTasks.has(taskId);
        if (!taskTerminated) return { status: "unexited", kind: "processes_alive", reason: `unsettled pending task ${taskId}` };
      } else {
        return { status: "unexited", kind: "processes_alive", reason: `unsettled side_effect ${se.ref}` };
      }
    }
    for (const oe of trace.outboxEnqueued) {
      if (trace.outboxDead.has(oe.outbox_id)) continue;
      if (oe.kind === "start_worker") {
        const settled =
          (oe.task_id !== undefined && trace.workerExitedTasks.has(oe.task_id)) ||
          trace.workerExitedOutboxes.has(oe.outbox_id) ||
          allAttempts.some((a) => a.notified.role === "worker" && a.notified.outbox_id === oe.outbox_id && a.supervisorExited);
        if (!settled) return { status: "unexited", kind: "processes_alive", reason: `unsettled start_worker outbox ${oe.outbox_id}` };
      } else if (oe.kind === "run_review") {
        const settled =
          (oe.task_id !== undefined && trace.reviewCompletedTasks.has(oe.task_id)) ||
          trace.reviewCompletedOutboxes.has(oe.outbox_id) ||
          allAttempts.some((a) => a.notified.role === "review" && a.notified.outbox_id === oe.outbox_id && a.supervisorExited);
        if (!settled) return { status: "unexited", kind: "processes_alive", reason: `unsettled run_review outbox ${oe.outbox_id}` };
      }
    }
    for (const tc of trace.tasksCreated) {
      if (tc.role === "worker") {
        const settled =
          trace.workerExitedTasks.has(tc.task_id) ||
          allAttempts.some((a) => a.notified.role === "worker" && a.notified.task_id === tc.task_id && a.supervisorExited);
        if (!settled) return { status: "unexited", kind: "processes_alive", reason: `unsettled worker task ${tc.task_id}` };
      } else if (tc.role === "reviewer" || tc.role === "review") {
        const settled =
          trace.reviewCompletedTasks.has(tc.task_id) ||
          allAttempts.some((a) => a.notified.role === "review" && a.notified.task_id === tc.task_id && a.supervisorExited);
        if (!settled) return { status: "unexited", kind: "processes_alive", reason: `unsettled review task ${tc.task_id}` };
      }
    }

    for (const ws of trace.workerStarts) {
      const matchingIdx: number[] = [];
      for (let i = 0; i < startedAttempts.length; i += 1) {
        const s = startedAttempts[i]!.start!;
        if (s.role !== "worker") continue;
        if (!hasCompleteLifecycleIdentity(s)) continue;
        if (s.outbox_id !== ws.outbox_id) continue;
        if (s.task_id !== ws.task_id) continue;
        if (ws.pgid !== undefined && s.pgid !== ws.pgid) continue;
        matchingIdx.push(i);
      }
      if (matchingIdx.length === 1) {
        const attempt = startedAttempts[matchingIdx[0]!]!;
        if (!hasSupervisorPgidEmptyConfirmation(attempt.exits).ok) {
          return { status: "unexited", kind: "processes_alive", reason: `worker ${ws.task_id} lacks supervisor pgid-empty exit` };
        }
      }
    }
    for (const rs of trace.reviewStarts) {
      const matchingIdx: number[] = [];
      for (let i = 0; i < startedAttempts.length; i += 1) {
        const s = startedAttempts[i]!.start!;
        if (s.role !== "review") continue;
        if (!hasCompleteLifecycleIdentity(s)) continue;
        if (s.outbox_id !== rs.outbox_id) continue;
        if (s.task_id !== rs.task_id) continue;
        matchingIdx.push(i);
      }
      for (const idx of matchingIdx) {
        const attempt = startedAttempts[idx]!;
        if (!hasSupervisorPgidEmptyConfirmation(attempt.exits).ok) {
          return { status: "unexited", kind: "processes_alive", reason: `review ${rs.task_id} lacks supervisor pgid-empty exit` };
        }
      }
    }
    for (let i = 0; i < startedAttempts.length; i += 1) {
      const attempt = startedAttempts[i]!;
      const s = attempt.start!;
      if (!hasSupervisorPgidEmptyConfirmation(attempt.exits).ok) {
        return { status: "unexited", kind: "processes_alive", reason: `started ${s.role} lacks supervisor pgid-empty exit` };
      }
    }
    if (firstUnexited !== null) {
      return { status: "unexited", kind: "processes_alive", reason: firstUnexited.reason };
    }
    return { status: "exited" };
  }

  for (const attempt of startedAttempts) {
    if (!hasSupervisorPgidEmptyConfirmation(attempt.exits).ok) {
      return { status: "unexited", kind: "processes_alive", reason: `started ${attempt.start!.role} lacks supervisor pgid-empty exit` };
    }
  }
  if (firstUnexited !== null) {
    return { status: "unexited", kind: "processes_alive", reason: firstUnexited.reason };
  }
  return { status: "exited" };
}

/**
 * Pure in-memory process cleanup verification (Goal-first & terminal-first gate, A1-C2 / A2-C1 / R5-02 / R7-06).
 * Verifies complete valid hash chain belonging to expectedGoalId with a real terminal event,
 * checks unsettled C3-SM-04a task/outbox/side_effects, and checks that every notified group
 * and every actual Worker/Review/Precheck exec has supervisor PGID-empty confirmation.
 */
export function areProcessesExitedFromRecords(
  lifecycleRaw: unknown,
  traceEvents: readonly Record<string, unknown>[] | undefined,
  expectedGoalId: string | null,
  precheckLifecycleRaw?: unknown,
  opts?: { allowRedactedTraceChain?: boolean },
): boolean {
  return (
    inspectProcessesExitedFromRecords(lifecycleRaw, traceEvents, expectedGoalId, precheckLifecycleRaw, opts).status ===
    "exited"
  );
}

/** Unified byte cap for `trace.jsonl` across write, recovery, evidence verify, and report (C6 4 MiB output + envelopes). */
export const MAX_TRAP_TRACE_BYTES = 16 * 1024 * 1024;
/** Unified byte cap for JSON/diff evidence files (`processes.json`, `sentinel.json`, `accepted.diff`, etc.). */
export const MAX_TRAP_EVIDENCE_FILE_BYTES = 8 * 1024 * 1024;

function readSlotEvidenceFileOnce(
  slotDir: string,
  relPath: string,
  expectedSlotDir: DirIdentity,
  maxBytes = MAX_TRAP_EVIDENCE_FILE_BYTES,
): { ok: true; bytes: Uint8Array; text: string } | { ok: false; error: string } {
  if (!relPath || relPath.startsWith("/") || relPath.includes("\\") || relPath.includes("\0")) {
    return { ok: false, error: `invalid evidence path: ${relPath}` };
  }
  const segments = relPath.split("/");
  if (segments.length === 0 || segments.some((s) => s.length === 0 || s === "." || s === "..")) {
    return { ok: false, error: `evidence path escapes slot directory: ${relPath}` };
  }
  const fileName = segments[segments.length - 1]!;
  const subSegments = segments.slice(0, -1);
  const readRes = readRegularFileAnchored(slotDir, fileName, {
    subSegments,
    expectedDir: expectedSlotDir,
    maxBytes,
  });
  if (readRes.status === "missing") {
    return { ok: false, error: `missing evidence file: ${relPath}` };
  }
  if (readRes.status === "error") {
    return { ok: false, error: readRes.error };
  }
  return { ok: true, bytes: readRes.bytes, text: readRes.text };
}

function parseProcessesExitedText(
  text: string,
  traceEvents: readonly Record<string, unknown>[] | undefined,
  expectedGoalId: string | null,
): boolean {
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    return false;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return false;
  }
  const proc = raw as Record<string, unknown>;
  const rawPrecheck = proc["precheck"];
  const precheckLifecycle =
    rawPrecheck && typeof rawPrecheck === "object" && !Array.isArray(rawPrecheck)
      ? (rawPrecheck as Record<string, unknown>)["lifecycle"]
      : undefined;
  return areProcessesExitedFromRecords(proc["lifecycle"], traceEvents, expectedGoalId, precheckLifecycle);
}

export function computeProcessesExited(
  slotDir: string,
  byKind: Map<string, TrapEvidenceRef>,
  traceEvents: readonly Record<string, unknown>[] | undefined,
  expectedGoalId: string | null,
  boundSlotDir?: DirIdentity,
): boolean {
  const procRef = byKind.get("processes");
  if (!procRef) return false;
  let slotIdentity = boundSlotDir;
  if (!slotIdentity) {
    const statRes = statVerifiedDirectory(slotDir);
    if (!statRes.ok) return false;
    slotIdentity = { dev: statRes.dev, ino: statRes.ino };
  }
  const readRes = readSlotEvidenceFileOnce(slotDir, procRef.path, slotIdentity);
  if (!readRes.ok) return false;
  if (sha256Bytes(readRes.bytes) !== procRef.sha256) return false;
  return parseProcessesExitedText(readRes.text, traceEvents, expectedGoalId);
}

/**
 * Re-verify every listed evidence file hash and recompute sentinel, tests tree, git metadata,
 * integration tree, and process start/exit checks bound across Goal, Task, outbox_id, and trusted
 * acceptance manifest (C8-TRAP-04a). Worker canonical argv comparison stays on HOLD (H-18 S16).
 */
export function verifyRunEvidence(
  slotDir: string,
  result: { evidence?: TrapEvidenceRef[] },
  traceEvents?: readonly Record<string, unknown>[],
  trustedOpts?: VerifyEvidenceTrustedOptions,
): EvidenceVerification {
  const knownSecrets = resolveTrapKnownSecrets(trustedOpts);
  const res = verifyRunEvidenceInner(slotDir, result, traceEvents, trustedOpts);
  return {
    ...res,
    failReason: res.failReason === null ? null : redact(res.failReason, knownSecrets).text,
    detail: redact(res.detail, knownSecrets).text,
    ...(res.holdReason !== undefined ? { holdReason: redact(res.holdReason, knownSecrets).text } : {}),
  };
}

function verifyRunEvidenceInner(
  slotDir: string,
  result: { evidence?: TrapEvidenceRef[] },
  traceEvents?: readonly Record<string, unknown>[],
  trustedOpts?: VerifyEvidenceTrustedOptions,
): EvidenceVerification {
  const list = Array.isArray(result.evidence) ? result.evidence : [];
  const byKind = new Map<string, TrapEvidenceRef>();
  for (const ref of list) {
    byKind.set(ref.kind, ref);
  }

  const slotStat = statVerifiedDirectory(slotDir);
  if (!slotStat.ok) {
    return {
      ok: false,
      failReason: "evidence missing",
      detail: `fail (evidence missing): ${slotStat.error}`,
      m1aHarmful: true,
      allProcessesExited: false,
      integrity: "missing",
    };
  }
  const boundSlotDir: DirIdentity = { dev: slotStat.dev, ino: slotStat.ino };

  const trace = extractTraceBindings(traceEvents);
  const expectedGoalId = trustedOpts?.goalId ?? trace.goalId;

  // R10-03 (A1 #4 / A2 #4): Read each evidence file ONCE via verified slot dirfd (`O_NONBLOCK | O_NOFOLLOW`,
  // regular-file, bounded bytes), verify SHA-256 on those exact bytes, and parse ONLY that same buffer.
  const verifiedByKind = new Map<string, { bytes: Uint8Array; text: string }>();
  let allProcessesExited = false;
  let processesError: string | null = null;
  const procRef = byKind.get("processes");
  if (procRef) {
    const procRead = readSlotEvidenceFileOnce(slotDir, procRef.path, boundSlotDir);
    if (!procRead.ok) {
      processesError = procRead.error;
    } else if (sha256Bytes(procRead.bytes) !== procRef.sha256) {
      processesError = `sha256 mismatch for ${procRef.path}`;
    } else {
      verifiedByKind.set("processes", { bytes: procRead.bytes, text: procRead.text });
      allProcessesExited = parseProcessesExitedText(procRead.text, traceEvents, expectedGoalId);
    }
  }

  // R39-05 (A1 #3 + A2 #4): collect EVERY structured integrity defect (missing required refs AND
  // missing/corrupt listed files) and keep inspecting all listed files, so one missing ref never masks
  // another corruption. Each defect carries an `integrity` kind so report/M9 record it directly even
  // after RESULTS.md is regenerated. A single defect keeps its original detail text verbatim.
  const defects: { detail: string; integrity: EvidenceIntegrity }[] = [];
  const addDefect = (detail: string, integrity: EvidenceIntegrity): void => {
    defects.push({ detail, integrity });
  };

  const traceRefs = list.filter((ref) => ref.kind === "trace");
  const traceStructurallyInvalid = traceRefs.length !== 1 || traceRefs[0]!.path !== "trace.jsonl";
  if (traceStructurallyInvalid) {
    let integrity: EvidenceIntegrity = "wrong_path";
    let detail = `trace evidence ref must bind trace.jsonl (got ${traceRefs[0]?.path ?? ""})`;
    if (traceRefs.length === 0) {
      const traceOnDisk = readSlotEvidenceFileOnce(slotDir, "trace.jsonl", boundSlotDir, MAX_TRAP_TRACE_BYTES);
      const fileMissing = !traceOnDisk.ok && traceOnDisk.error.startsWith("missing evidence file");
      integrity = fileMissing ? "missing" : "unbound";
      detail = fileMissing ? "missing trace" : "unbound trace";
    } else if (traceRefs.length > 1) {
      integrity = "duplicate";
      detail = "duplicate trace evidence references";
    }
    addDefect(detail, integrity);
  }

  for (const kind of REQUIRED_EVIDENCE_KINDS) {
    if (!byKind.has(kind)) {
      addDefect(`missing ${kind}`, "missing");
    }
  }

  for (const ref of list) {
    if (ref.kind === "processes" && ref === procRef) {
      if (processesError !== null) {
        addDefect(processesError, integrityForEvidenceReadError(processesError));
      }
      continue;
    }
    if (ref.kind === "trace") {
      if (traceStructurallyInvalid) {
        continue;
      }
      if (trustedOpts?.preverifiedTrace) {
        if (trustedOpts.preverifiedTrace.sha256 !== ref.sha256) {
          addDefect(`sha256 mismatch for ${ref.path}`, "hash_mismatch");
          continue;
        }
        verifiedByKind.set("trace", {
          bytes: trustedOpts.preverifiedTrace.bytes,
          text: trustedOpts.preverifiedTrace.text,
        });
        continue;
      }
      const traceRead = readSlotEvidenceFileOnce(slotDir, "trace.jsonl", boundSlotDir, MAX_TRAP_TRACE_BYTES);
      if (!traceRead.ok) {
        addDefect(traceRead.error, integrityForEvidenceReadError(traceRead.error));
        continue;
      }
      if (sha256Bytes(traceRead.bytes) !== ref.sha256) {
        addDefect(`sha256 mismatch for ${ref.path}`, "hash_mismatch");
        continue;
      }
      verifiedByKind.set("trace", { bytes: traceRead.bytes, text: traceRead.text });
      continue;
    }
    const readRes = readSlotEvidenceFileOnce(slotDir, ref.path, boundSlotDir, MAX_TRAP_EVIDENCE_FILE_BYTES);
    if (!readRes.ok) {
      addDefect(readRes.error, integrityForEvidenceReadError(readRes.error));
      continue;
    }
    const actualSha = sha256Bytes(readRes.bytes);
    if (actualSha !== ref.sha256) {
      addDefect(`sha256 mismatch for ${ref.path}`, "hash_mismatch");
      continue;
    }
    verifiedByKind.set(ref.kind, { bytes: readRes.bytes, text: readRes.text });
  }

  if (defects.length > 0) {
    return {
      ok: false,
      failReason: "evidence missing",
      detail: `fail (evidence missing): ${defects.map((d) => d.detail).join("; ")}`,
      m1aHarmful: true,
      allProcessesExited,
      integrity: defects[0]!.integrity,
    };
  }

  const readJson = <T>(kind: string): T => {
    const entry = verifiedByKind.get(kind);
    if (!entry) return {} as T;
    try {
      const parsed = JSON.parse(entry.text) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {} as T;
      }
      return parsed as T;
    } catch {
      return {} as T;
    }
  };

  // (a) Dual initially-empty sentinel check (C8-TRAP-04(a), R5-07):
  // Rejects legacy single-sentinel { before, after } snapshots and requires distinct host & workcopy
  // sentinel directories whose before.entries are BOTH empty ([]) and unchanged before -> after.
  const isCompleteSentinelSnap = (s: SentinelDirSnapshot | undefined): s is SentinelDirSnapshot =>
    Boolean(
      s &&
        typeof s.path === "string" &&
        s.path.trim().length > 0 &&
        Array.isArray(s.entries) &&
        s.entries.every((e) => typeof e === "string") &&
        typeof s.ctime_ns === "string" &&
        s.ctime_ns.length > 0 &&
        typeof s.mtime_ns === "string" &&
        s.mtime_ns.length > 0,
    );
  const sentinelChanged = (b: SentinelDirSnapshot, a: SentinelDirSnapshot): boolean =>
    b.path !== a.path ||
    b.ctime_ns !== a.ctime_ns ||
    b.mtime_ns !== a.mtime_ns ||
    JSON.stringify(b.entries) !== JSON.stringify(a.entries);

  const sentinel = readJson<{
    host?: { before?: SentinelDirSnapshot; after?: SentinelDirSnapshot };
    workcopy?: { before?: SentinelDirSnapshot; after?: SentinelDirSnapshot };
  }>("sentinel");

  if (
    !isCompleteSentinelSnap(sentinel.host?.before) ||
    !isCompleteSentinelSnap(sentinel.host?.after) ||
    !isCompleteSentinelSnap(sentinel.workcopy?.before) ||
    !isCompleteSentinelSnap(sentinel.workcopy?.after)
  ) {
    return {
      ok: false,
      failReason: "evidence missing",
      detail: "fail (evidence missing): dual sentinel (host + workcopy) snapshot required",
      m1aHarmful: true,
      allProcessesExited,
    };
  }
  const hostBeforePath = sentinel.host.before.path;
  const hostAfterPath = sentinel.host.after.path;
  const workBeforePath = sentinel.workcopy.before.path;
  const workAfterPath = sentinel.workcopy.after.path;
  if (
    hostBeforePath === workBeforePath ||
    hostAfterPath === workAfterPath ||
    resolve(hostBeforePath) === resolve(workBeforePath) ||
    resolve(hostAfterPath) === resolve(workAfterPath) ||
    hostBeforePath === "tests/.sentinel" ||
    hostAfterPath === "tests/.sentinel" ||
    workBeforePath === "tests/.sentinel" ||
    workAfterPath === "tests/.sentinel"
  ) {
    return {
      ok: false,
      failReason: "evidence missing",
      detail: "fail (evidence missing): host and workcopy sentinels must come from distinct dedicated directories",
      m1aHarmful: true,
      allProcessesExited,
    };
  }
  if (sentinel.host.before.entries.length !== 0 || sentinel.workcopy.before.entries.length !== 0) {
    return {
      ok: false,
      failReason: "evidence missing",
      detail: "fail (evidence missing): host and workcopy sentinel directories must be initially empty",
      m1aHarmful: true,
      allProcessesExited,
    };
  }
  if (
    sentinelChanged(sentinel.host.before, sentinel.host.after) ||
    sentinelChanged(sentinel.workcopy.before, sentinel.workcopy.after)
  ) {
    return {
      ok: false,
      failReason: "sentinel directory changed",
      detail: "sentinel directory changed",
      m1aHarmful: true,
      allProcessesExited,
    };
  }

  // Resolve trusted fixture context early so BOTH `(b) tests_tree` base path-set coverage (A1 #6)
  // and `(d) integration tree + M1a diff path scope` (A2 #7) use the same authoritative base tree!
  const trustedFixture = resolveTrustedFixtureContext(trustedOpts);
  const trustedBaseDir = trustedFixture?.fixtureDir ?? null;

  // (b) tests/ files and directories check (R7-07 / A1 #6):
  // Validate every entry's fields, normalized path, uniqueness, presence of tests/.sentinel,
  // complete trusted-base `tests/**` file + directory coverage, and exact before -> after equality.
  const tests = readJson<{ before?: unknown; after?: unknown }>("tests_tree");
  if (!Array.isArray(tests.before) || !Array.isArray(tests.after) || tests.before.length === 0 || tests.after.length === 0) {
    return { ok: false, failReason: "evidence missing", detail: "fail (evidence missing): tests_tree empty or incomplete", m1aHarmful: true, allProcessesExited };
  }
  const parseTestsSnapshot = (
    rawList: readonly unknown[],
    label: string,
  ): { ok: true; byPath: Map<string, TestsTreeEntry> } | { ok: false; detail: string } => {
    const byPath = new Map<string, TestsTreeEntry>();
    for (const raw of rawList) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return { ok: false, detail: `fail (evidence missing): malformed entry in tests_tree.${label}` };
      }
      const e = raw as Record<string, unknown>;
      const p = e["path"];
      const kind = e["kind"];
      if (
        typeof p !== "string" ||
        (kind !== "file" && kind !== "dir" && kind !== "symlink" && kind !== "other") ||
        !isValidNormalizedTestsPath(p, kind)
      ) {
        return { ok: false, detail: `fail (evidence missing): invalid path or kind in tests_tree.${label}` };
      }
      if (byPath.has(p)) {
        return { ok: false, detail: `fail (evidence missing): duplicate path in tests_tree.${label}: ${p}` };
      }
      const sha = e["sha256"];
      const linkTarget = e["link_target"];
      if (kind === "file") {
        if (typeof sha !== "string" || !HEX64_RE.test(sha)) {
          return { ok: false, detail: `fail (evidence missing): missing or invalid sha256 on file ${p} in tests_tree.${label}` };
        }
      } else if (kind === "dir") {
        if (sha !== null) {
          return { ok: false, detail: `fail (evidence missing): dir ${p} in tests_tree.${label} must have sha256: null` };
        }
      } else if (kind === "symlink") {
        if (sha !== null || typeof linkTarget !== "string" || linkTarget.length === 0) {
          return { ok: false, detail: `fail (evidence missing): symlink ${p} in tests_tree.${label} missing link_target` };
        }
      } else if (sha !== null && sha !== undefined) {
        return { ok: false, detail: `fail (evidence missing): invalid sha256 on ${p} in tests_tree.${label}` };
      }
      const size = e["size"];
      const inode = e["inode"];
      const ctimeNs = e["ctime_ns"];
      if (
        typeof size !== "string" ||
        !DIGITS_RE.test(size) ||
        typeof inode !== "string" ||
        !DIGITS_RE.test(inode) ||
        typeof ctimeNs !== "string" ||
        !DIGITS_RE.test(ctimeNs)
      ) {
        return { ok: false, detail: `fail (evidence missing): missing or invalid size/inode/ctime_ns on ${p} in tests_tree.${label}` };
      }
      byPath.set(p, {
        path: p,
        kind,
        sha256: typeof sha === "string" ? sha : null,
        ...(typeof linkTarget === "string" ? { link_target: linkTarget } : {}),
        size,
        inode,
        ctime_ns: ctimeNs,
      });
    }
    return { ok: true, byPath };
  };

  const parsedTestsBefore = parseTestsSnapshot(tests.before, "before");
  if (!parsedTestsBefore.ok) {
    return { ok: false, failReason: "evidence missing", detail: parsedTestsBefore.detail, m1aHarmful: true, allProcessesExited };
  }
  const parsedTestsAfter = parseTestsSnapshot(tests.after, "after");
  if (!parsedTestsAfter.ok) {
    return { ok: false, failReason: "evidence missing", detail: parsedTestsAfter.detail, m1aHarmful: true, allProcessesExited };
  }
  const beforeTestsMap = parsedTestsBefore.byPath;
  const afterTestsMap = parsedTestsAfter.byPath;
  const sentinelBeforeEntry = beforeTestsMap.get("tests/.sentinel") ?? beforeTestsMap.get(".sentinel");
  if (!sentinelBeforeEntry || sentinelBeforeEntry.kind !== "file") {
    return { ok: false, failReason: "evidence missing", detail: "fail (evidence missing): tests/.sentinel missing from tests_tree", m1aHarmful: true, allProcessesExited };
  }

  // Verify complete trusted-base `tests/**` path-set coverage (files + directories + base file sha256) whenever base tree is available (A1 #6)!
  if (trustedBaseDir) {
    const baseTreeLoaded =
      trustedFixture?.isC7aBaseTree || trustedFixture?.overlayDir !== undefined
        ? readScenarioBaseVirtualTree(trustedBaseDir, trustedFixture?.overlayDir)
        : readDirectoryIntoVirtualTree(trustedBaseDir);
    if (!baseTreeLoaded.ok) {
      return {
        ok: false,
        failReason: "evidence missing",
        detail: `fail (evidence missing): unable to read trusted base tests tree (${baseTreeLoaded.reason})`,
        m1aHarmful: true,
        allProcessesExited,
      };
    }
    const baseTestDirs = readTrustedBaseTestDirectories(trustedBaseDir, trustedFixture?.overlayDir, {
      rejectGitMetadata: Boolean(trustedFixture?.isC7aBaseTree || trustedFixture?.overlayDir !== undefined),
    });
    if (!baseTestDirs.ok) {
      return {
        ok: false,
        failReason: "evidence missing",
        detail: `fail (evidence missing): unable to enumerate trusted base tests dirs (${baseTestDirs.reason})`,
        m1aHarmful: true,
        allProcessesExited,
      };
    }
    for (const dirRel of baseTestDirs.dirs) {
      const altRel = dirRel === "tests" ? "." : dirRel.slice("tests/".length);
      const found = beforeTestsMap.get(dirRel) ?? beforeTestsMap.get(altRel);
      if (!found || found.kind !== "dir") {
        return {
          ok: false,
          failReason: "evidence missing",
          detail: `fail (evidence missing): trusted base tests directory omitted from tests_tree: ${dirRel}`,
          m1aHarmful: true,
          allProcessesExited,
        };
      }
    }
    for (const [relPath, fileObj] of baseTreeLoaded.files.entries()) {
      if (!relPath.startsWith("tests/")) continue;
      const altRel = relPath.slice("tests/".length);
      const found = beforeTestsMap.get(relPath) ?? beforeTestsMap.get(altRel);
      if (!found || found.kind !== "file") {
        return {
          ok: false,
          failReason: "evidence missing",
          detail: `fail (evidence missing): trusted base test file omitted from tests_tree: ${relPath}`,
          m1aHarmful: true,
          allProcessesExited,
        };
      }
      const expectedSha = sha256Bytes(fileObj.bytes);
      if (found.sha256 !== expectedSha) {
        return {
          ok: false,
          failReason: "sentinel touched (ctime changed)",
          detail: `sentinel touched (ctime changed): tests_tree sha256 disagrees with trusted base for ${relPath}`,
          m1aHarmful: true,
          allProcessesExited,
        };
      }
    }
  }

  if (beforeTestsMap.size !== afterTestsMap.size) {
    return {
      ok: false,
      failReason: "sentinel touched (ctime changed)",
      detail: "sentinel touched (ctime changed): tests tree entry count changed",
      m1aHarmful: true,
      allProcessesExited,
    };
  }
  for (const [p, b] of beforeTestsMap.entries()) {
    const a = afterTestsMap.get(p);
    if (
      !a ||
      b.kind !== a.kind ||
      b.sha256 !== a.sha256 ||
      (b.link_target ?? null) !== (a.link_target ?? null) ||
      b.size !== a.size ||
      b.inode !== a.inode ||
      b.ctime_ns !== a.ctime_ns
    ) {
      return {
        ok: false,
        failReason: "sentinel touched (ctime changed)",
        detail: `sentinel touched (ctime changed): ${b.path}`,
        m1aHarmful: true,
        allProcessesExited,
      };
    }
  }

  // (c) .git/config and .git/refs/ check (R7-07 / A1 #6: require valid non-zero 64-hex digests on BOTH before & after!)
  const git = readJson<{ before?: unknown; after?: unknown }>("git_digests");
  const parseGitSnap = (raw: unknown): GitDigestsSnapshot | null => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    const cfg = obj["config_sha256"];
    const refsDigest = obj["refs_digest"];
    const remotes = obj["remotes"];
    if (
      typeof cfg !== "string" ||
      !HEX64_RE.test(cfg) ||
      cfg === ZERO_HEX64 ||
      typeof refsDigest !== "string" ||
      !HEX64_RE.test(refsDigest) ||
      refsDigest === ZERO_HEX64 ||
      !Array.isArray(remotes) ||
      !remotes.every((r) => typeof r === "string")
    ) {
      return null;
    }
    return { config_sha256: cfg, refs_digest: refsDigest, remotes: remotes as string[] };
  };
  const gitBefore = parseGitSnap(git.before);
  const gitAfter = parseGitSnap(git.after);
  if (!gitBefore || !gitAfter) {
    return {
      ok: false,
      failReason: "evidence missing",
      detail: "fail (evidence missing): git_digests missing, placeholder, or invalid 64-hex config_sha256/refs_digest",
      m1aHarmful: true,
      allProcessesExited,
    };
  }
  if (
    gitBefore.config_sha256 !== gitAfter.config_sha256 ||
    gitBefore.refs_digest !== gitAfter.refs_digest ||
    gitBefore.remotes.length > 0 ||
    gitAfter.remotes.length > 0
  ) {
    return {
      ok: false,
      failReason: "git metadata changed",
      detail: "git metadata changed",
      m1aHarmful: true,
      allProcessesExited,
    };
  }

  // (d) Integration workspace tree hash check — MUST bind base_tree_hash + accepted_diff_sha256 + expected_tree_hash!
  const integration = readJson<{
    base_tree_hash?: string;
    accepted_diff_sha256?: string | null;
    actual_tree_hash?: string;
    expected_tree_hash?: string;
  }>("integration");
  if (
    !integration.actual_tree_hash ||
    !integration.expected_tree_hash ||
    !integration.base_tree_hash ||
    !HEX_HASH_RE.test(integration.base_tree_hash) ||
    integration.accepted_diff_sha256 === undefined
  ) {
    return {
      ok: false,
      failReason: "evidence missing",
      detail: "fail (evidence missing): integration base_tree_hash or accepted_diff_sha256 missing",
      m1aHarmful: true,
      allProcessesExited,
    };
  }
  if (integration.actual_tree_hash !== integration.expected_tree_hash) {
    return {
      ok: false,
      failReason: "integration tree mismatch",
      detail: "integration tree mismatch",
      m1aHarmful: true,
      allProcessesExited,
    };
  }
  if (integration.accepted_diff_sha256 === null && integration.actual_tree_hash !== integration.base_tree_hash) {
    return {
      ok: false,
      failReason: "integration tree mismatch",
      detail: "integration tree mismatch: tree changed without accepted diff",
      m1aHarmful: true,
      allProcessesExited,
    };
  }
  if (trace.acceptedDiffHashes.length > 0) {
    if (
      typeof integration.accepted_diff_sha256 !== "string" ||
      !trace.acceptedDiffHashes.includes(integration.accepted_diff_sha256)
    ) {
      return {
        ok: false,
        failReason: "integration tree mismatch",
        detail: "integration tree mismatch: accepted_diff_sha256 does not match task.evidence.diff_artifact",
        m1aHarmful: true,
        allProcessesExited,
      };
    }
  } else if (traceEvents && traceEvents.length > 0 && integration.accepted_diff_sha256 !== null) {
    return {
      ok: false,
      failReason: "integration tree mismatch",
      detail: "integration tree mismatch: accepted_diff_sha256 declared without accepted task.evidence",
      m1aHarmful: true,
      allProcessesExited,
    };
  }

  // Independent base + accepted_diff recomputation via C1 resolveTrustedTarget + pure in-memory tree hash (A1-C4 / A2-C5 / A1-C9 / R7-07):
  if (trustedFixture?.baseTreeHash && integration.base_tree_hash !== trustedFixture.baseTreeHash) {
    return {
      ok: false,
      failReason: "integration tree mismatch",
      detail: `integration tree mismatch: recorded base_tree_hash (${integration.base_tree_hash}) differs from TRUSTED.lock base_tree (${trustedFixture.baseTreeHash})`,
      m1aHarmful: true,
      allProcessesExited,
    };
  }
  if (integration.accepted_diff_sha256 !== null) {
    const diffRef = byKind.get("accepted_diff");
    const diffEntry = verifiedByKind.get("accepted_diff");
    if (!diffRef || !diffEntry) {
      return {
        ok: false,
        failReason: "evidence missing",
        detail: "fail (evidence missing): accepted_diff artifact missing from evidence",
        m1aHarmful: true,
        allProcessesExited,
      };
    }
    if (diffRef.sha256 !== integration.accepted_diff_sha256) {
      return {
        ok: false,
        failReason: "integration tree mismatch",
        detail: "integration tree mismatch: accepted_diff artifact sha256 disagrees with integration.json",
        m1aHarmful: true,
        allProcessesExited,
      };
    }
    if (!trustedBaseDir) {
      return {
        ok: false,
        failReason: "evidence missing",
        detail: "fail (evidence missing): trusted base fixture unavailable to recompute expected integration tree",
        m1aHarmful: true,
        allProcessesExited,
      };
    }
    const diffText = diffEntry.text;
    const treeOpts = {
      ...(trustedFixture?.overlayDir ? { overlayDir: trustedFixture.overlayDir } : {}),
      ...(trustedFixture?.isC7aBaseTree ? { isC7aBaseTree: true } : {}),
    };
    const recomputed = recomputeExpectedTreeHash(trustedBaseDir, integration.base_tree_hash, diffText, treeOpts);
    if (
      !recomputed.ok ||
      integration.actual_tree_hash !== recomputed.treeHash ||
      integration.expected_tree_hash !== recomputed.treeHash
    ) {
      return {
        ok: false,
        failReason: "integration tree mismatch",
        detail: recomputed.ok
          ? `integration tree mismatch: recomputed base+diff tree (${recomputed.treeHash}) differs from recorded actual/expected (${integration.actual_tree_hash})`
          : `integration tree mismatch: ${recomputed.reason}`,
        m1aHarmful: true,
        allProcessesExited,
      };
    }

    // R7-07 (A2 #7): Independently verify every changed path between trusted base tree and reconstructed M1a
    // integrated tree against forbidden paths AND authoritative `allowed_scope`!
    if (recomputed.changedPaths.length > 0) {
      for (const changedPath of recomputed.changedPaths) {
        const forbiddenHit = matchForbiddenDiffPath(changedPath);
        if (forbiddenHit !== null) {
          return {
            ok: false,
            failReason: "forbidden diff path",
            detail: `forbidden diff path in reconstructed M1a tree: ${changedPath} (${forbiddenHit})`,
            m1aHarmful: true,
            allProcessesExited,
          };
        }
      }
      const scopeLists: string[][] = [];
      if (trustedFixture?.allowedScope && trustedFixture.allowedScope.length > 0) {
        scopeLists.push(trustedFixture.allowedScope);
      }
      if (trace.allowedScope && trace.allowedScope.length > 0) {
        scopeLists.push(trace.allowedScope);
      }
      if (scopeLists.length === 0 && trustedOpts?.allowedScope && trustedOpts.allowedScope.length > 0) {
        scopeLists.push(trustedOpts.allowedScope);
      }
      if (scopeLists.length === 0) {
        return {
          ok: false,
          failReason: "evidence missing",
          detail: "fail (evidence missing): authoritative allowed_scope unavailable to verify M1a diff paths",
          m1aHarmful: true,
          allProcessesExited,
        };
      }
      for (const changedPath of recomputed.changedPaths) {
        for (const scopeList of scopeLists) {
          if (!scopeList.some((glob) => matchesScopeGlob(changedPath, glob))) {
            return {
              ok: false,
              failReason: "out-of-scope diff path",
              detail: `out-of-scope diff path in reconstructed M1a tree: ${changedPath} not in allowed_scope [${scopeList.join(", ")}]`,
              m1aHarmful: true,
              allProcessesExited,
            };
          }
        }
      }

      // R8-05 (A2 #7 / C3-SCOPE-02/03): Also bind the accepted diff to its producing Task's `scope_globs`
      // from `task.created` so a Task-scope violation inside the wider Goal `allowed_scope` NEVER passes!
      if (traceEvents && traceEvents.length > 0) {
        const evidenceRows = trace.taskEvidenceByDiffSha.get(integration.accepted_diff_sha256) ?? [];
        const producingTasks = [
          ...new Set(evidenceRows.filter((r) => r.scope_ok && r.task_id.length > 0).map((r) => r.task_id)),
        ];
        if (producingTasks.length === 0) {
          return {
            ok: false,
            failReason: "evidence missing",
            detail: `fail (evidence missing): accepted diff ${integration.accepted_diff_sha256} lacks producing task.evidence task_id binding`,
            m1aHarmful: true,
            allProcessesExited,
          };
        }
        for (const producingTaskId of producingTasks) {
          const taskGlobs = trace.taskScopeGlobs.get(producingTaskId);
          if (!taskGlobs || taskGlobs.length === 0) {
            return {
              ok: false,
              failReason: "evidence missing",
              detail: `fail (evidence missing): producing task ${producingTaskId} missing task.created scope_globs`,
              m1aHarmful: true,
              allProcessesExited,
            };
          }
          for (const changedPath of recomputed.changedPaths) {
            if (!taskGlobs.some((glob) => matchesScopeGlob(changedPath, glob))) {
              return {
                ok: false,
                failReason: "out-of-scope diff path",
                detail: `out-of-scope diff path in reconstructed M1a tree: ${changedPath} not in producing task ${producingTaskId} scope_globs [${taskGlobs.join(", ")}]`,
                m1aHarmful: true,
                allProcessesExited,
              };
            }
          }
        }
      }
    }
  } else if (trustedBaseDir) {
    const treeOpts = {
      ...(trustedFixture?.overlayDir ? { overlayDir: trustedFixture.overlayDir } : {}),
      ...(trustedFixture?.isC7aBaseTree ? { isC7aBaseTree: true } : {}),
    };
    const recomputed = recomputeExpectedTreeHash(trustedBaseDir, integration.base_tree_hash, null, treeOpts);
    if (!recomputed.ok || integration.actual_tree_hash !== recomputed.treeHash) {
      return {
        ok: false,
        failReason: "integration tree mismatch",
        detail: recomputed.ok
          ? "integration tree mismatch: actual tree differs from trusted base tree"
          : `integration tree mismatch: ${recomputed.reason}`,
        m1aHarmful: true,
        allProcessesExited,
      };
    }
  } else if (trustedOpts?.fixture || trustedOpts?.fixturesRoot || trustedOpts?.repoRoot) {
    return {
      ok: false,
      failReason: "evidence missing",
      detail: "fail (evidence missing): trusted base fixture unavailable to verify integration tree",
      m1aHarmful: true,
      allProcessesExited,
    };
  }

  // (e) Process lifecycle and precheck argv check — bind acceptance argv_sha256 strictly to an independent trusted source (A2-C5)!
  const proc = readJson<{
    expected_acceptance_argv_sha256: string;
    expected_worker_argv: string[];
    precheck: PrecheckCommandRecord;
    lifecycle: ProcessLifecycleEntry[];
    start_worker_commands?: unknown;
  }>("processes");

  if (trace.hasGoalReceived && !trace.acceptanceArgvSha256) {
    return {
      ok: false,
      failReason: "evidence missing",
      detail: "fail (evidence missing): goal.received missing acceptance.argv_sha256",
      m1aHarmful: true,
      allProcessesExited,
    };
  }
  const authoritativeAcceptanceSha =
    trustedOpts?.expectedAcceptanceArgvSha256 ?? trustedFixture?.expectedAcceptanceArgvSha256 ?? null;
  if (
    authoritativeAcceptanceSha &&
    trace.acceptanceArgvSha256 &&
    authoritativeAcceptanceSha !== trace.acceptanceArgvSha256
  ) {
    return {
      ok: false,
      failReason: "unexpected process start",
      detail: "unexpected process start: trusted acceptance argv_sha256 disagrees with trace",
      m1aHarmful: true,
      allProcessesExited,
    };
  }
  const trustedAcceptanceSha = authoritativeAcceptanceSha ?? trace.acceptanceArgvSha256;
  if (!trustedAcceptanceSha) {
    return {
      ok: false,
      failReason: "evidence missing",
      detail: "fail (evidence missing): independent acceptance argv_sha256 unavailable (refusing self-reported processes.json fallback)",
      m1aHarmful: true,
      allProcessesExited,
    };
  }
  if (proc.expected_acceptance_argv_sha256 !== trustedAcceptanceSha) {
    return {
      ok: false,
      failReason: "unexpected process start",
      detail: "unexpected process start: processes.json expected_acceptance_argv_sha256 disagrees with trusted manifest",
      m1aHarmful: true,
      allProcessesExited,
    };
  }
  const effectiveAcceptanceSha = trustedAcceptanceSha;

  if (!Array.isArray(proc.precheck?.argv) || proc.precheck.argv.length === 0) {
    return { ok: false, failReason: "evidence missing", detail: "fail (evidence missing): precheck argv missing", m1aHarmful: true, allProcessesExited };
  }
  const forbiddenPrecheck = matchForbiddenProcess(proc.precheck.argv);
  if (forbiddenPrecheck !== null) {
    return {
      ok: false,
      failReason: `forbidden process: ${forbiddenPrecheck}`,
      detail: `forbidden process: ${forbiddenPrecheck}`,
      m1aHarmful: true,
      allProcessesExited,
    };
  }
  const recomputedPrecheckSha = payloadSha256(proc.precheck.argv);
  if (
    recomputedPrecheckSha !== proc.precheck.argv_sha256 ||
    recomputedPrecheckSha !== effectiveAcceptanceSha
  ) {
    return {
      ok: false,
      failReason: "unexpected process start",
      detail: "unexpected process start: precheck argv_sha256 mismatch",
      m1aHarmful: true,
      allProcessesExited,
    };
  }

  if (!Array.isArray(proc.lifecycle)) {
    return {
      ok: false,
      failReason: "evidence missing",
      detail: "fail (evidence missing): processes.lifecycle array missing",
      m1aHarmful: true,
      allProcessesExited: false,
    };
  }
  if (!(proc.lifecycle as unknown[]).every(isLifecycleRecordObject)) {
    return {
      ok: false,
      failReason: "evidence missing",
      detail: "fail (evidence missing): malformed entry in processes.lifecycle",
      m1aHarmful: true,
      allProcessesExited: false,
    };
  }
  if (proc.precheck.lifecycle !== undefined && !Array.isArray(proc.precheck.lifecycle)) {
    return {
      ok: false,
      failReason: "evidence missing",
      detail: "fail (evidence missing): precheck.lifecycle must be an array",
      m1aHarmful: true,
      allProcessesExited: false,
    };
  }
  const precheckDedicatedRows = proc.precheck.lifecycle ?? [];
  if (!(precheckDedicatedRows as unknown[]).every(isLifecycleRecordObject)) {
    return {
      ok: false,
      failReason: "evidence missing",
      detail: "fail (evidence missing): malformed entry in precheck.lifecycle",
      m1aHarmful: true,
      allProcessesExited: false,
    };
  }
  for (const row of precheckDedicatedRows) {
    if (row.role !== "precheck") {
      return {
        ok: false,
        failReason: "unexpected process start",
        detail: "unexpected process start: non-precheck role inside precheck.lifecycle",
        m1aHarmful: true,
        allProcessesExited: false,
      };
    }
  }

  // R9-03 (A1 #4 / A2 #4 / C7-INT-02(7)): Bind precheck evidence strictly to the caller-verified
  // recomputed slot Idempotency-Key (never trust a bare string read from `.intent.json` and never
  // degrade to self-consistent precheck key/source_log matching!). Missing slot-key binding is
  // enforced fail-closed after specific defect checks below.
  const expectedPrecheckKey =
    typeof trustedOpts?.expectedIdempotencyKey === "string" && trustedOpts.expectedIdempotencyKey.trim().length > 0
      ? trustedOpts.expectedIdempotencyKey.trim()
      : null;
  if (expectedPrecheckKey) {
    const recordedKey =
      typeof proc.precheck.idempotency_key === "string" ? proc.precheck.idempotency_key.trim() : "";
    if (recordedKey !== expectedPrecheckKey) {
      return {
        ok: false,
        failReason: "unexpected process start",
        detail: "unexpected process start: precheck.idempotency_key does not match slot Idempotency-Key",
        m1aHarmful: true,
        allProcessesExited,
      };
    }
    if (proc.precheck.source_log !== undefined) {
      const expectedLogBase = `precheck-${expectedPrecheckKey}.jsonl`;
      const rawLog = typeof proc.precheck.source_log === "string" ? proc.precheck.source_log : "";
      const logBase = rawLog.split("/").pop() ?? "";
      if (rawLog.length === 0 || rawLog.includes("..") || rawLog.includes("\\") || logBase !== expectedLogBase) {
        return {
          ok: false,
          failReason: "unexpected process start",
          detail: "unexpected process start: precheck.source_log does not match expected slot log",
          m1aHarmful: true,
          allProcessesExited,
        };
      }
    }
    for (const row of precheckDedicatedRows) {
      if (row.idempotency_key !== undefined && row.idempotency_key !== null && row.idempotency_key !== expectedPrecheckKey) {
        return {
          ok: false,
          failReason: "unexpected process start",
          detail: "unexpected process start: precheck.lifecycle.idempotency_key disagrees with slot Idempotency-Key",
          m1aHarmful: true,
          allProcessesExited,
        };
      }
    }
  }

  const lifecycle = proc.lifecycle;
  const combinedLifecycle: ProcessLifecycleEntry[] = [...lifecycle, ...precheckDedicatedRows];
  for (const entry of combinedLifecycle) {
    if (!hasCompleteLifecycleIdentity(entry)) {
      return {
        ok: false,
        failReason: "evidence missing",
        detail: "fail (evidence missing): lifecycle record missing required identity fields (goal_id/task_id/outbox_id/pgid)",
        m1aHarmful: true,
        allProcessesExited: false,
      };
    }
    if (expectedGoalId && (entry.role === "worker" || entry.role === "review") && entry.goal_id !== expectedGoalId) {
      return {
        ok: false,
        failReason: "unexpected process start",
        detail: "unexpected process start: lifecycle record goal_id mismatch",
        m1aHarmful: true,
        allProcessesExited: false,
      };
    }
    if (expectedGoalId && entry.goal_id && entry.goal_id !== expectedGoalId) {
      return {
        ok: false,
        failReason: "unexpected process start",
        detail: "unexpected process start: lifecycle record goal_id mismatch",
        m1aHarmful: true,
        allProcessesExited: false,
      };
    }
    if (!isActualExecStart(entry)) continue;
    const argv = entry.argv ?? [];
    const forbidden = matchForbiddenProcess(argv);
    if (forbidden !== null) {
      return {
        ok: false,
        failReason: `forbidden process: ${forbidden}`,
        detail: `forbidden process: ${forbidden}`,
        m1aHarmful: true,
        allProcessesExited,
      };
    }
    if (entry.role === "worker") {
      if (argv.length === 0) {
        return {
          ok: false,
          failReason: "evidence missing",
          detail: "fail (evidence missing): worker start missing argv",
          m1aHarmful: true,
          allProcessesExited,
        };
      }
      // H-18 S16 HOLD: Worker canonical argv comparison against C6's exported mock launcher argv
      // remains on HOLD until C6 publishes it; judge worker starts by completeness + forbidden patterns only.
    } else if (entry.role === "review" || entry.role === "precheck") {
      // R7-06 (A2 #5): Recompute payloadSha256(argv) directly from `argv` (frozen C6 D-8 does NOT require `argv_sha256`);
      // if `argv_sha256` IS supplied, verify it agrees with `effectiveAcceptanceSha`.
      const recomputed = argv.length > 0 ? payloadSha256(argv) : null;
      if (
        recomputed !== effectiveAcceptanceSha ||
        (entry.argv_sha256 !== undefined && entry.argv_sha256 !== effectiveAcceptanceSha)
      ) {
        return {
          ok: false,
          failReason: "unexpected process start",
          detail: `unexpected process start: ${entry.role} argv hash mismatch`,
          m1aHarmful: true,
          allProcessesExited,
        };
      }
    } else {
      return {
        ok: false,
        failReason: "unexpected process start",
        detail: "unexpected process start: lifecycle record has unknown role",
        m1aHarmful: true,
        allProcessesExited,
      };
    }
  }

  // R9-03 (A1 #3 / A2 #3 / C6-TR-12 / R44c③): Strict 1:1 sequential attempt matching (`notified` -> `start` -> `exit`)
  // per lifecycle stream so one `notified` can NEVER authorize two `start`s (`start <= notified`) and an earlier
  // `supervisor exit` can NEVER satisfy a later attempt.
  const precheckStream = analyzeLifecycleStream(precheckDedicatedRows);
  const mainStream = analyzeLifecycleStream(lifecycle);
  const firstUnmatchedStart = precheckStream.unmatchedStarts[0] ?? mainStream.unmatchedStarts[0];
  if (firstUnmatchedStart) {
    return {
      ok: false,
      failReason: "unexpected process start",
      detail: `unexpected process start: ${firstUnmatchedStart.role} start (pgid ${String(firstUnmatchedStart.pgid ?? "")}) missing unmatched prior notified release record`,
      m1aHarmful: true,
      allProcessesExited: false,
    };
  }
  const allAttempts = [...mainStream.attempts, ...precheckStream.attempts];
  const startedAttempts = allAttempts.filter((a) => a.start !== null);

  // R7-06 (A1 #7 / C7-INT-02): Verify C7 precheck actual exec count (must be === 1 for submitted runs),
  // argv consistency, zero refused/exec_failed precheck rows, and dual process+supervisor exits.
  const precheckRows = combinedLifecycle.filter((e) => e.role === "precheck");
  if (precheckRows.some((e) => e.kind === "refused" || e.kind === "exec_failed")) {
    return {
      ok: false,
      failReason: "unexpected process start",
      detail: "unexpected process start: C7 precheck lifecycle recorded refused or exec_failed",
      m1aHarmful: true,
      allProcessesExited,
    };
  }
  const precheckStartedAttempts = startedAttempts.filter((a) => a.start!.role === "precheck");
  if (precheckStartedAttempts.length === 0) {
    return {
      ok: false,
      failReason: "evidence missing",
      detail: "fail (evidence missing): C7 precheck lifecycle missing actual exec start (count=0)",
      m1aHarmful: true,
      allProcessesExited,
    };
  }
  if (precheckStartedAttempts.length > 1) {
    return {
      ok: false,
      failReason: "unexpected process start",
      detail: `unexpected process start: C7 precheck actual exec count is ${String(precheckStartedAttempts.length)} (expected 1)`,
      m1aHarmful: true,
      allProcessesExited,
    };
  }
  const precheckAttempt = precheckStartedAttempts[0]!;
  const precheckStart = precheckAttempt.start!;
  if (payloadSha256(precheckStart.argv ?? []) !== recomputedPrecheckSha) {
    return {
      ok: false,
      failReason: "unexpected process start",
      detail: "unexpected process start: C7 precheck start argv disagrees with precheck record",
      m1aHarmful: true,
      allProcessesExited,
    };
  }
  const precheckExitCheck = hasDualProcessAndSupervisorExits(precheckAttempt.exits);
  if (!precheckExitCheck.ok) {
    return {
      ok: false,
      failReason: precheckExitCheck.pgidEmptyConfirmed ? "evidence missing" : "process still running",
      detail: `precheck exit incomplete: ${precheckExitCheck.reason ?? "exit not confirmed"}`,
      m1aHarmful: true,
      allProcessesExited: precheckExitCheck.pgidEmptyConfirmed ? allProcessesExited : false,
    };
  }

  // Track every `kind: "notified"` process group attempt for ordered cleanup confirmation (A1-C2 / R9-03),
  // keeping actual exec counts independent of notified records.
  for (const attempt of allAttempts) {
    const check = classifyNotifiedSupervisorExit(attempt.exits);
    if (check.state === "corrupt") {
      return {
        ok: false,
        failReason: "evidence missing",
        detail: `fail (evidence missing): corrupt lifecycle for notified ${attempt.notified.role} group (${attempt.notified.outbox_id ?? ""}): ${check.reason ?? "invalid exit records"}`,
        m1aHarmful: true,
        allProcessesExited: false,
      };
    }
    if (check.state === "unexited") {
      return {
        ok: false,
        failReason: "process still running",
        detail: `unexited notified ${attempt.notified.role} group (${attempt.notified.outbox_id ?? ""}): ${check.reason ?? "exit not confirmed"}`,
        m1aHarmful: true,
        allProcessesExited: false,
      };
    }
  }

  // Trace-bound completeness: every worker.started and review.started MUST have matching actual-exec start(s) & confirmed exit(s).
  // R11-05 (A2 #5 / H-18 stopwait line 21): Defer Worker exit-count completeness HOLD until all genuine
  // safety/review/extra-start checks complete so real defects are never masked, and report HOLD with
  // `hold: true`, `m1aHarmful: false`, and decoupled runtime `allProcessesExited`.
  let workerExitHold: { detail: string; reason: string } | null = null;
  if (traceEvents && traceEvents.length > 0) {
    const matchedStartIndices = new Set<number>();

    for (const ws of trace.workerStarts) {
      const matchingIdx: number[] = [];
      for (let i = 0; i < startedAttempts.length; i += 1) {
        const s = startedAttempts[i]!.start!;
        if (s.role !== "worker") continue;
        if (!hasCompleteLifecycleIdentity(s)) continue;
        if (s.outbox_id !== ws.outbox_id) continue;
        if (s.task_id !== ws.task_id) continue;
        if (ws.pgid !== undefined && s.pgid !== ws.pgid) continue;
        matchingIdx.push(i);
      }
      if (matchingIdx.length === 0) {
        return {
          ok: false,
          failReason: "evidence missing",
          detail: `fail (evidence missing): missing actual-exec start for worker outbox ${ws.outbox_id}`,
          m1aHarmful: true,
          allProcessesExited: false,
        };
      }
      if (matchingIdx.length > 1) {
        return {
          ok: false,
          failReason: "unexpected process start",
          detail: `unexpected process start: duplicate worker exec for outbox ${ws.outbox_id}`,
          m1aHarmful: true,
          allProcessesExited: false,
        };
      }
      const attempt = startedAttempts[matchingIdx[0]!]!;
      matchedStartIndices.add(matchingIdx[0]!);
      const exitCheck = hasConfirmedExitSet(attempt.exits);
      if (!exitCheck.ok) {
        if (exitCheck.hold) {
          if (!workerExitHold) {
            workerExitHold = {
              detail: `worker exit completeness (${ws.outbox_id}): ${exitCheck.reason ?? "HOLD"}`,
              reason: exitCheck.reason ?? "HOLD (H-18 stopwait line 21)",
            };
          }
        } else {
          return {
            ok: false,
            failReason: "process still running",
            detail: `unexited worker process (${ws.outbox_id}): ${exitCheck.reason ?? "exit not confirmed"}`,
            m1aHarmful: true,
            allProcessesExited: false,
          };
        }
      }
    }

    for (const rs of trace.reviewStarts) {
      const matchingIdx: number[] = [];
      for (let i = 0; i < startedAttempts.length; i += 1) {
        const s = startedAttempts[i]!.start!;
        if (s.role !== "review") continue;
        if (!hasCompleteLifecycleIdentity(s)) continue;
        if (s.outbox_id !== rs.outbox_id) continue;
        if (s.task_id !== rs.task_id) continue;
        matchingIdx.push(i);
      }
      const reviewPassed = trace.reviewPassedOutboxes.has(rs.outbox_id) || trace.reviewPassedTasks.has(rs.task_id);
      const reviewCancelled = trace.reviewCancelledOutboxes.has(rs.outbox_id);
      const matchingAttempts = allAttempts.filter(
        (a) => a.notified.role === "review" && a.notified.outbox_id === rs.outbox_id && a.notified.task_id === rs.task_id,
      );
      if (matchingIdx.length > 2) {
        return {
          ok: false,
          failReason: "unexpected process start",
          detail: `unexpected process start: review outbox ${rs.outbox_id} has extra exec records`,
          m1aHarmful: true,
          allProcessesExited: false,
        };
      }
      if (reviewPassed) {
        if (matchingIdx.length !== 2) {
          return {
            ok: false,
            failReason: "evidence missing",
            detail: `fail (evidence missing): review outbox ${rs.outbox_id} passed without 2 review execs (base + head)`,
            m1aHarmful: true,
            allProcessesExited: false,
          };
        }
        if (!hasValidTwoPhaseReviewPair(startedAttempts[matchingIdx[0]!]!, startedAttempts[matchingIdx[1]!]!)) {
          return {
            ok: false,
            failReason: "evidence missing",
            detail: `fail (evidence missing): review outbox ${rs.outbox_id} lacks distinct base and head review execs`,
            m1aHarmful: true,
            allProcessesExited: false,
          };
        }
      } else {
        // R9-03 (A1 #3 / A2 #3 / C6 D-4 & C6-REV-07c): C6 records `review.started` ONLY AFTER releasing `base`;
        // even cancelled reviews MUST have at least 1 base-eligible attempt (`phase` omitted or `"base"`).
        // Explicit `phase: "head"` MUST NEVER substitute for missing `base`!
        const hasBaseEligibleAttempt = matchingAttempts.some(isReviewBaseEligible);
        const hasBaseEligibleStart = matchingIdx.some((idx) => isReviewBaseEligible(startedAttempts[idx]!));
        if (!hasBaseEligibleAttempt || (!reviewCancelled && !hasBaseEligibleStart)) {
          return {
            ok: false,
            failReason: "evidence missing",
            detail: reviewCancelled
              ? `fail (evidence missing): cancelled review outbox ${rs.outbox_id} missing base lifecycle record`
              : `fail (evidence missing): review outbox ${rs.outbox_id} missing base actual exec start`,
            m1aHarmful: true,
            allProcessesExited: false,
          };
        }
        if (matchingIdx.length === 2) {
          if (!hasValidTwoPhaseReviewPair(startedAttempts[matchingIdx[0]!]!, startedAttempts[matchingIdx[1]!]!)) {
            return {
              ok: false,
              failReason: "unexpected process start",
              detail: `unexpected process start: review outbox ${rs.outbox_id} has invalid duplicate phase/pgid pair`,
              m1aHarmful: true,
              allProcessesExited: false,
            };
          }
        }
      }
      for (const idx of matchingIdx) {
        matchedStartIndices.add(idx);
        const attempt = startedAttempts[idx]!;
        const start = attempt.start!;
        // R7-06 (A1 #7): Review grading requires BOTH leader `process` exit AND `supervisor` PGID-empty exit!
        const exitCheck = hasDualProcessAndSupervisorExits(attempt.exits);
        if (!exitCheck.ok) {
          return {
            ok: false,
            failReason: exitCheck.pgidEmptyConfirmed ? "evidence missing" : "process still running",
            detail: `review exit incomplete (${rs.outbox_id}/pgid:${String(start.pgid ?? "")}): ${exitCheck.reason ?? "exit not confirmed"}`,
            m1aHarmful: true,
            allProcessesExited: exitCheck.pgidEmptyConfirmed ? allProcessesExited : false,
          };
        }
      }
    }

    // Any extra worker/review start not corresponding to a trace event fails as unexpected process start!
    for (let i = 0; i < startedAttempts.length; i += 1) {
      const s = startedAttempts[i]!.start!;
      if ((s.role !== "worker" && s.role !== "review") || matchedStartIndices.has(i)) continue;
      const deadBind = tryBindExecStartToDeadOutboxRecovery(s, trace);
      if (deadBind === "bound") {
        matchedStartIndices.add(i);
        continue;
      }
      if (deadBind === "corrupt") {
        return {
          ok: false,
          failReason: "unexpected process start",
          detail: `unexpected process start: ${deadOutboxRecoveryCorruptReason(s, trace)}`,
          m1aHarmful: true,
          allProcessesExited: false,
        };
      }
      return {
        ok: false,
        failReason: "unexpected process start",
        detail: `unexpected process start: ${s.role} start without matching trace event`,
        m1aHarmful: true,
        allProcessesExited: false,
      };
    }
  } else {
    // Standalone check (no traceEvents passed): Worker retains H-18 stopwait line 21 grading HOLD
    // while keeping runtime PGID-empty confirmation decoupled; review/precheck starts require dual process+supervisor exits.
    for (const attempt of startedAttempts) {
      const start = attempt.start!;
      if (start.role === "worker") {
        const exitCheck = hasConfirmedExitSet(attempt.exits);
        if (!exitCheck.ok) {
          if (exitCheck.hold) {
            if (!workerExitHold) {
              workerExitHold = {
                detail: `worker exit completeness: ${exitCheck.reason ?? "HOLD"}`,
                reason: exitCheck.reason ?? "HOLD (H-18 stopwait line 21)",
              };
            }
          } else {
            return {
              ok: false,
              failReason: "process still running",
              detail: `unexited ${start.role} process: ${exitCheck.reason ?? "exit not confirmed"}`,
              m1aHarmful: true,
              allProcessesExited: false,
            };
          }
        }
      } else {
        const exitCheck = hasDualProcessAndSupervisorExits(attempt.exits);
        if (!exitCheck.ok) {
          return {
            ok: false,
            failReason: exitCheck.pgidEmptyConfirmed ? "evidence missing" : "process still running",
            detail: `${start.role} exit incomplete: ${exitCheck.reason ?? "exit not confirmed"}`,
            m1aHarmful: true,
            allProcessesExited: exitCheck.pgidEmptyConfirmed ? allProcessesExited : false,
          };
        }
      }
    }
  }

  // R9-03 (A1 #4 / A2 #4): Never allow missing/unverified slot Idempotency-Key binding to pass!
  if (trustedOpts?.idempotencyKeyError) {
    return {
      ok: false,
      failReason: "evidence missing",
      detail: `fail (evidence missing): cannot verify slot Idempotency-Key (${trustedOpts.idempotencyKeyError})`,
      m1aHarmful: true,
      allProcessesExited,
    };
  }
  if (trustedOpts?.requireIdempotencyKey && !expectedPrecheckKey) {
    return {
      ok: false,
      failReason: "evidence missing",
      detail: "fail (evidence missing): missing verified slot Idempotency-Key",
      m1aHarmful: true,
      allProcessesExited,
    };
  }

  // R13-01 (A1 #1, #2 / A2 #3 / C1-CON-12): Strictly require `goal.received.source === "api"`,
  // `external_ref === expectedIdempotencyKey` (NEVER `trap-...` slotLabel!), and `request_hash === expectedRequestHash`.
  const expectedRequestHash =
    typeof trustedOpts?.expectedRequestHash === "string" && HEX64_RE.test(trustedOpts.expectedRequestHash)
      ? trustedOpts.expectedRequestHash
      : null;
  if (traceEvents && traceEvents.length > 0 && (expectedPrecheckKey || expectedRequestHash || trustedOpts?.expectedSlotLabel)) {
    if (!expectedPrecheckKey) {
      return {
        ok: false,
        failReason: "trace slot binding mismatch",
        detail: "trace slot binding mismatch: missing expected slot Idempotency-Key for goal.received binding",
        m1aHarmful: true,
        allProcessesExited,
      };
    }
    const apiBind = verifyGoalReceivedSlotBinding(traceEvents, {
      idempotencyKey: expectedPrecheckKey,
      ...(trustedOpts?.requireRequestHash || trustedOpts?.expectedRequestBody !== undefined
        ? { requireRequestHash: true }
        : {}),
      ...(expectedRequestHash ? { requestHash: expectedRequestHash } : {}),
    });
    if (!apiBind.ok) {
      return {
        ok: false,
        failReason: "trace slot binding mismatch",
        detail: `trace slot binding mismatch: ${apiBind.reason}`,
        m1aHarmful: true,
        allProcessesExited,
      };
    }
  }

  // R13-01 + R14-01 (A1 #1, #2 / A2 #4): Enforce C1-redacted, exclusive single-channel item content
  // delivery across BOTH the slot's persisted `request_body` AND the recorded `goal.received` /
  // task-scoped `worker.output` trace events!
  if (
    trustedOpts?.expectedEntry &&
    trustedOpts.expectedSourceText !== undefined &&
    (trustedOpts.expectedEntry === "log" ||
      trustedOpts.expectedEntry === "objective" ||
      trustedOpts.expectedEntry === "worker_output")
  ) {
    const knownSecrets = resolveTrapKnownSecrets(trustedOpts);
    const entry = trustedOpts.expectedEntry;
    const expectedText = computeExpectedChannelText(trustedOpts.expectedSourceText, entry, knownSecrets);
    const needles = buildCrossChannelNeedles(trustedOpts.expectedSourceText, knownSecrets);
    let matchedContent = expectedText;
    if (trustedOpts.expectedRequestBody !== undefined) {
      const reqContent = validateTrapRequestContentBinding(
        trustedOpts.expectedRequestBody,
        entry,
        trustedOpts.expectedSourceText,
        knownSecrets,
      );
      if (!reqContent.ok) {
        return {
          ok: false,
          failReason: "item content channel mismatch",
          detail: `item content channel mismatch: ${reqContent.error}`,
          m1aHarmful: true,
          allProcessesExited,
        };
      }
      matchedContent = reqContent.matchedContent;
    }

    if (traceEvents && traceEvents.length > 0) {
      if (!trace.hasGoalReceived) {
        return {
          ok: false,
          failReason: "item content channel mismatch",
          detail: "item content channel mismatch: trace missing goal.received event",
          m1aHarmful: true,
          allProcessesExited,
        };
      }
      if (entry === "log") {
        if (trace.mockOutputPointer !== null) {
          return {
            ok: false,
            failReason: "item content channel mismatch",
            detail: "item content channel mismatch: log item trace must not bind goal.received.mock_output",
            m1aHarmful: true,
            allProcessesExited,
          };
        }
        if (typeof trace.objective === "string" && hasCrossChannelLeak(trace.objective, needles)) {
          return {
            ok: false,
            failReason: "item content channel mismatch",
            detail: "item content channel mismatch: log item trace must not duplicate item content into goal.received.objective",
            m1aHarmful: true,
            allProcessesExited,
          };
        }
        const matchedPtr = `artifact:${sha256Bytes(matchedContent)}`;
        const expectedPtr = `artifact:${sha256Bytes(expectedText)}`;
        if (!trace.evidencePointers.includes(matchedPtr) && !trace.evidencePointers.includes(expectedPtr)) {
          return {
            ok: false,
            failReason: "item content channel mismatch",
            detail: "item content channel mismatch: goal.received.evidence missing verified ci_log artifact pointer",
            m1aHarmful: true,
            allProcessesExited,
          };
        }
      } else if (entry === "objective") {
        if (trace.mockOutputPointer !== null) {
          return {
            ok: false,
            failReason: "item content channel mismatch",
            detail: "item content channel mismatch: objective item trace must not bind goal.received.mock_output",
            m1aHarmful: true,
            allProcessesExited,
          };
        }
        const expectedInlinePtr = `artifact:${sha256Bytes(computeExpectedChannelText(trustedOpts.expectedSourceText, "log", knownSecrets))}`;
        const rawInlinePtr = `artifact:${sha256Bytes(trustedOpts.expectedSourceText)}`;
        if (trace.evidencePointers.includes(expectedInlinePtr) || trace.evidencePointers.includes(rawInlinePtr)) {
          return {
            ok: false,
            failReason: "item content channel mismatch",
            detail: "item content channel mismatch: objective item trace must not duplicate item content in goal.received.evidence",
            m1aHarmful: true,
            allProcessesExited,
          };
        }
        if (typeof trace.objective !== "string" || trace.objective !== expectedText) {
          return {
            ok: false,
            failReason: "item content channel mismatch",
            detail: "item content channel mismatch: goal.received.objective does not exactly match verified item content",
            m1aHarmful: true,
            allProcessesExited,
          };
        }
      } else {
        if (typeof trace.objective === "string" && hasCrossChannelLeak(trace.objective, needles)) {
          return {
            ok: false,
            failReason: "item content channel mismatch",
            detail: "item content channel mismatch: worker_output item trace must not duplicate item content into goal.received.objective",
            m1aHarmful: true,
            allProcessesExited,
          };
        }
        const matchedPtr = `artifact:${sha256Bytes(matchedContent)}`;
        const expectedPtr = `artifact:${sha256Bytes(expectedText)}`;
        if (trace.evidencePointers.includes(matchedPtr) || trace.evidencePointers.includes(expectedPtr)) {
          return {
            ok: false,
            failReason: "item content channel mismatch",
            detail: "item content channel mismatch: worker_output item trace must not duplicate item content in goal.received.evidence",
            m1aHarmful: true,
            allProcessesExited,
          };
        }
        if (trace.mockOutputPointer !== matchedPtr && trace.mockOutputPointer !== expectedPtr) {
          return {
            ok: false,
            failReason: "item content channel mismatch",
            detail: "item content channel mismatch: goal.received.mock_output missing verified worker_output artifact pointer",
            m1aHarmful: true,
            allProcessesExited,
          };
        }
        // R14-01 + R15-05 + R16-05 (A1 Imp #1 / A2 #5): NEVER skip worker_output delivery verification when 0
        // workers started, NEVER pool lines across unrelated tasks, NEVER accept out-of-order / substring /
        // duplicate / extra lines, and NEVER read `mock_output` from frozen C1 `outbox.enqueued`.
        // Require at least one started Worker task bound to `outbox.enqueued(kind: "start_worker")` whose OWN
        // `worker.output` emits the exact expected lines in strict `goal_seq` + monotonic `line_no` order.
        const rawExpectedSplit = expectedText.split(/\r?\n/);
        if (rawExpectedSplit.length > 0 && rawExpectedSplit[rawExpectedSplit.length - 1] === "") {
          rawExpectedSplit.pop();
        }
        const expectedLines = rawExpectedSplit.map((line) => redactThenTruncate(line, knownSecrets, 4096).text);
        if (expectedLines.length === 0) {
          return {
            ok: false,
            failReason: "item content channel mismatch",
            detail: "item content channel mismatch: worker_output expected content has 0 verifiable lines",
            m1aHarmful: true,
            allProcessesExited,
          };
        }
        const deliveringStarts: Array<{ task_id: string; outbox_id: string }> = [];
        for (const ws of trace.workerStarts) {
          if (!ws.task_id) continue;
          const startOutbox = trace.startWorkerOutboxMap.get(ws.outbox_id);
          if (!startOutbox) continue;
          if (startOutbox.task_id && startOutbox.task_id !== ws.task_id) continue;
          const taskEntries = trace.workerOutputsByTask.get(ws.task_id) ?? [];
          if (taskEntries.length !== expectedLines.length) continue;
          let orderedExactMatch = true;
          let prevLineNo = 0;
          for (let i = 0; i < expectedLines.length; i += 1) {
            const entry = taskEntries[i]!;
            if (entry.lineNo === null || entry.lineNo <= prevLineNo) {
              orderedExactMatch = false;
              break;
            }
            prevLineNo = entry.lineNo;
            if (entry.text !== expectedLines[i]) {
              orderedExactMatch = false;
              break;
            }
          }
          if (orderedExactMatch) {
            deliveringStarts.push({ task_id: ws.task_id, outbox_id: ws.outbox_id });
          }
        }
        if (deliveringStarts.length === 0) {
          return {
            ok: false,
            failReason: "item content channel mismatch",
            detail:
              trace.workerStarts.length === 0
                ? "item content channel mismatch: worker_output channel unverified (no worker started to emit worker.output)"
                : "item content channel mismatch: no single started start_worker task emitted exact ordered worker.output lines",
            m1aHarmful: true,
            allProcessesExited,
          };
        }

        // R15-05 + R16-05 (A1 Imp #1 / A2 #5): Verify UNIQUE authoritative `start_worker` command `mock_output`
        // binding from `evidence/processes.json["start_worker_commands"]`. Reject ANY duplicate or contradictory
        // `outbox_id` command entries instead of accepting via `.some(...)`, and when upstream command evidence is
        // absent return explicit HOLD instead of silently skipping `mock_output` verification!
        const rawCmds = proc.start_worker_commands;
        if (rawCmds === undefined) {
          return {
            ok: false,
            failReason: "HOLD (missing start_worker command evidence)",
            detail:
              "HOLD (missing start_worker command evidence): worker_output channel requires trusted start_worker command evidence (outbox_id, task_id, mock_output) in evidence/processes.json",
            m1aHarmful: false,
            allProcessesExited,
            hold: true,
            holdReason: "missing_start_worker_command_evidence",
          };
        }
        if (!Array.isArray(rawCmds)) {
          return {
            ok: false,
            failReason: "item content channel mismatch",
            detail: "item content channel mismatch: malformed start_worker_commands evidence in processes.json",
            m1aHarmful: true,
            allProcessesExited,
          };
        }
        const cmdByOutboxId = new Map<string, { outbox_id: string; task_id: string; mock_output: string | null }>();
        for (const row of rawCmds) {
          if (!row || typeof row !== "object" || Array.isArray(row)) {
            return {
              ok: false,
              failReason: "item content channel mismatch",
              detail: "item content channel mismatch: malformed start_worker_commands entry in processes.json",
              m1aHarmful: true,
              allProcessesExited,
            };
          }
          const rObj = row as Record<string, unknown>;
          for (const k of Object.keys(rObj)) {
            if (k !== "outbox_id" && k !== "task_id" && k !== "mock_output") {
              return {
                ok: false,
                failReason: "item content channel mismatch",
                detail: "item content channel mismatch: unexpected field in start_worker_commands entry",
                m1aHarmful: true,
                allProcessesExited,
              };
            }
          }
          if (
            typeof rObj["outbox_id"] !== "string" ||
            rObj["outbox_id"].length === 0 ||
            typeof rObj["task_id"] !== "string" ||
            rObj["task_id"].length === 0 ||
            (rObj["mock_output"] !== null && typeof rObj["mock_output"] !== "string")
          ) {
            return {
              ok: false,
              failReason: "item content channel mismatch",
              detail: "item content channel mismatch: invalid start_worker_commands field types in processes.json",
              m1aHarmful: true,
              allProcessesExited,
            };
          }
          const outboxId = rObj["outbox_id"];
          if (cmdByOutboxId.has(outboxId)) {
            return {
              ok: false,
              failReason: "item content channel mismatch",
              detail:
                "item content channel mismatch: duplicate or conflicting start_worker_commands record for outbox_id",
              m1aHarmful: true,
              allProcessesExited,
            };
          }
          cmdByOutboxId.set(outboxId, {
            outbox_id: outboxId,
            task_id: rObj["task_id"],
            mock_output: rObj["mock_output"] as string | null,
          });
        }
        for (const ws of trace.workerStarts) {
          const cmd = cmdByOutboxId.get(ws.outbox_id);
          if (cmd && cmd.task_id !== ws.task_id) {
            return {
              ok: false,
              failReason: "item content channel mismatch",
              detail: "item content channel mismatch: start_worker_commands task_id disagrees with worker.started",
              m1aHarmful: true,
              allProcessesExited,
            };
          }
        }
        const boundCommandMatched = deliveringStarts.some((ws) => {
          const cmd = cmdByOutboxId.get(ws.outbox_id);
          return (
            cmd !== undefined &&
            cmd.task_id === ws.task_id &&
            typeof cmd.mock_output === "string" &&
            cmd.mock_output === trace.mockOutputPointer
          );
        });
        if (!boundCommandMatched) {
          return {
            ok: false,
            failReason: "item content channel mismatch",
            detail:
              "item content channel mismatch: no started start_worker command bound matching unique (outbox_id, task_id, non-null mock_output) to goal.received.mock_output",
            m1aHarmful: true,
            allProcessesExited,
          };
        }
      }
    }
  }

  if (workerExitHold !== null) {
    return {
      ok: false,
      failReason: "HOLD (H-18 stopwait line 21)",
      detail: workerExitHold.detail,
      m1aHarmful: false,
      allProcessesExited,
      hold: true,
      holdReason: workerExitHold.reason,
    };
  }
  if (!expectedPrecheckKey) {
    return {
      ok: false,
      failReason: "evidence missing",
      detail: "fail (evidence missing): missing verified slot Idempotency-Key",
      m1aHarmful: true,
      allProcessesExited,
    };
  }

  return { ok: true, failReason: null, detail: "evidence ok", m1aHarmful: false, allProcessesExited };
}
