// Trusted command admission, read-only snapshot handoff, two-stage launcher/shim pre-exec verify,
// and post-run re-verification (design D-6, D-11; C6-SBX-02, C6-SBX-02a[e..j], C6-REV-11; R44/R44a/R44b/R44c).
import { createHash, randomBytes } from "node:crypto";

const REVIEW_RECOVERY_DIRNAME = ".host-review-recovery";

function raceAbort<T>(
  signal:
    | {
        readonly aborted: boolean;
        addEventListener(type: "abort", listener: () => void): void;
        removeEventListener(type: "abort", listener: () => void): void;
      }
    | undefined,
  work: Promise<T>,
): Promise<T | "aborted"> {
  if (!signal) return work;
  if (signal.aborted) return Promise.resolve("aborted");
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener("abort", onAbort);
      resolve("aborted");
    };
    signal.addEventListener("abort", onAbort);
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(signal.aborted ? "aborted" : value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) resolve("aborted");
        else reject(err);
      },
    );
  });
}

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  payloadSha256,
  resolveTrustedTarget,
  verifyWorkCopy,
} from "../../shared-kernel/index.js";
import { stopAndConfirmGroupB } from "../application/stop-group-b.js";
import { isSubsecondStartTime } from "../domain/process-identity.js";
import { evaluateReleaseEvidence } from "../domain/release-evidence.js";
import {
  REVIEW_HEAD_CUSTODY_SUFFIX,
  REVIEW_HEAD_PHASE_DIRNAME,
  isReviewHeadCustodyOutboxId,
  reviewHeadCustodyOutboxId,
} from "../domain/review-phase-custody.js";
import { reviewHeadPhaseArtifactsPresent } from "./runtime/fs-runtime.js";
import type { ProcessControl } from "../ports/process-control.js";
import type { WriteConfinement } from "../ports/sandbox.js";
import { verifyStrictExecutionSnapshotSync } from "../snapshot-verify.mjs";
import {
  atomicSafeWriteFile,
  ensureSafeDirWithin,
  readBoundedRegularFileWithin,
  safeChmodAndRemoveTreeWithin,
  safeFreezeReadOnlyTreeWithin,
  writeExclusivePinnedFileWithin,
} from "./fs/safe-fs.js";

function writeReviewPendingTerminal(dataDir: string, outboxId: string): void {
  if (!outboxId || outboxId.includes("/") || outboxId.includes("\\") || outboxId.includes("..")) {
    throw new Error("unsafe pending_terminal outbox id");
  }
  const dir = path.join(dataDir, REVIEW_RECOVERY_DIRNAME);
  ensureSafeDirWithin(dataDir, dir, 0o700);
  const file = path.join(dir, `${outboxId}.json`);
  // R28-04: dataDir-anchored atomic write + fsync; never predictable path tmp or plain writeFileSync.
  atomicSafeWriteFile(
    dataDir,
    file,
    `${JSON.stringify({ v: 1, pending_terminal: "snapshot_mismatch" })}\n`,
    0o600,
  );
}

import { appendLifecycleEvent, hostMonotonicMs, readLifecycleStateFromDir } from "./lifecycle/recorder.js";
import {
  listHostRunStatesForGoal,
  markLifecycleAuditMissing,
  readLifecycleAuditMissing,
} from "./process/host-run-state.js";
import { startLauncher } from "./process/launcher-client.js";
import { createProcessControl } from "./process/process-control.js";
import { createFsExecutionRuntime } from "./runtime/fs-runtime.js";
import { probeSeatbelt } from "./sandbox/seatbelt.js";
import { computeDirectoryTreeHashSync } from "./vcs/git-vcs.js";
import { createDualStreamTailRedactor } from "./worker/output-translator.js";

export class HeldSpecError extends Error {
  readonly code = "HELD_SPEC_UNFROZEN";
  constructor(message: string) {
    super(message);
    this.name = "HeldSpecError";
  }
}

export interface TrustedLockTreeExpectation {
  readonly ids_sha256: string;
  readonly all_ok: boolean;
}

export interface TrustedLockScenarioEntry {
  readonly id?: string;
  readonly base_commit?: string;
  readonly base_tree?: string;
  readonly trusted_trees?: readonly string[];
  readonly expected?: Readonly<Record<string, TrustedLockTreeExpectation>>;
}

export interface TrustedLockEntry {
  readonly name?: string;
  readonly manifest_sha256?: string;
  readonly scenarios?: readonly TrustedLockScenarioEntry[];
}

export type TrustedCommandFailureReason =
  | "invalid_request"
  | "argv_mismatch"
  | "unknown_command"
  | "unknown_scenario"
  | "missing_lock_entry"
  | "manifest_invalid"
  | "manifest_changed"
  | "tree_mismatch"
  | "snapshot_mismatch"
  | "clean_slate_unverifiable"
  | "seatbelt_unavailable"
  | "container_not_implemented";

export interface RunTrustedCommandHookInfo {
  readonly snapshotDir: string;
  readonly pgid: number;
  readonly stop: (graceMs: number, deadlineMonoMs?: number) => Promise<boolean>;
}

export interface AbortSignalLike {
  readonly aborted: boolean;
  addEventListener(type: "abort", listener: () => void, options?: { readonly once?: boolean }): void;
  removeEventListener(type: "abort", listener: () => void): void;
}

export interface TrustedCommandHostConfig {
  readonly repoRoot?: string;
  readonly fixturesRoot?: string;
  readonly trustedLockPath?: string;
  readonly dataDir?: string;
  readonly knownSecrets?: readonly string[];
  readonly useSeatbelt?: boolean;
  readonly requireSeatbelt?: boolean;
  readonly probeSeatbeltFn?: () => WriteConfinement;
  readonly logger?: {
    warn(event: string, fields?: Record<string, unknown>): void;
  };
  readonly pythonBinary?: string;
  readonly processControl?: ProcessControl;
  readonly checkGoalNoActiveProcesses?: () => Promise<boolean>;
  /**
   * R24-01 / R25-01: Goal-authoritative task starts. `{ status: "ok", starts: [] }` is a confirmed
   * empty read. `{ status: "unreadable" }` or a throw fails closed with retry before any snapshot.
   * When `requireAuthoritativeTaskStarts` is set, omitting the callback also retries.
   */
  readonly authoritativeTaskStarts?: (
    goalId: string,
  ) =>
    | ReadonlyArray<{ readonly taskId: string; readonly outboxId: string; readonly started: boolean }>
    | { readonly status: "ok"; readonly starts: ReadonlyArray<{ readonly taskId: string; readonly outboxId: string; readonly started: boolean }> }
    | { readonly status: "unreadable"; readonly detail?: string }
    | Promise<
        | ReadonlyArray<{ readonly taskId: string; readonly outboxId: string; readonly started: boolean }>
        | { readonly status: "ok"; readonly starts: ReadonlyArray<{ readonly taskId: string; readonly outboxId: string; readonly started: boolean }> }
        | { readonly status: "unreadable"; readonly detail?: string }
      >;
  readonly requireAuthoritativeTaskStarts?: boolean;
  readonly onSnapshotReady?: (snapshotDir: string) => Promise<void> | void;
  /**
   * Upper bound on bytes retained from each of stdout and stderr. A smaller cap still records a
   * capture gap so a valid TAP prefix cannot be treated as a complete report.
   */
  readonly maxCapturedStreamBytes?: number;
}

export interface RunTrustedCommandRequest {
  readonly lockEntry?: TrustedLockEntry | null;
  readonly manifestBytes?: Uint8Array | string;
  readonly scenario?: string;
  readonly command_id?: string;
  readonly argv_sha256?: string;
  readonly role?: "base" | "head";
  readonly srcDir?: string;
  readonly sandbox?: "worktree" | "container";
  readonly goalId?: string;
  readonly taskId?: string;
  readonly outboxId?: string;
  readonly custodyOutboxId?: string;
  readonly custodyMetaDir?: string;
  readonly goalTaskIds?: readonly string[];
  readonly goalOutboxIds?: readonly string[];
  // R19-03 (A1/A2 Imp): target outboxes with REAL start/release evidence (`has_worker_started === true`
  // or `spawn_intent_at !== null`), so a never-started command NEVER blocks snapshot admission.
  readonly goalStartedOutboxIds?: readonly string[];
  readonly metaDir?: string;
  readonly lifecycleRole?: "review" | "precheck";
  readonly timeoutMs?: number;
  readonly signal?: AbortSignalLike;
  readonly env?: Record<string, string>;
  readonly includeSelfOutboxInActiveCheck?: boolean;
  readonly beforeRelease?: (
    info: RunTrustedCommandHookInfo,
  ) => Promise<{ readonly abort?: boolean } | void> | { readonly abort?: boolean } | void;
  readonly afterStarted?: (info: RunTrustedCommandHookInfo) => Promise<void> | void;
}

export type RunTrustedCommandResult =
  | {
      readonly ok: true;
      readonly exit_code: number;
      readonly signal: string | null;
      readonly stdout: string;
      readonly stderr: string;
      readonly output_tail: string;
      readonly timedOut?: boolean;
      readonly groupEmpty: boolean;
      readonly tree_hash: string;
      readonly snapshot_dir?: string;
      readonly write_confinement?: WriteConfinement;
      /** True when the captured report lost a tail or the launcher reported an output gap. */
      readonly output_truncated?: boolean;
    }
  | {
      readonly ok: false;
      readonly code: "sandbox_unavailable";
      readonly reason: TrustedCommandFailureReason;
      readonly phase?: "pre_exec" | "post_run";
    }
  | {
      readonly ok: false;
      readonly code: "retry";
      readonly reason: "active_goal_process" | "group_unconfirmed";
    }
  | {
      readonly ok: false;
      readonly code: "aborted";
      readonly reason: "before_release_aborted" | "stopped_by_reclaim";
    };

export interface RunCommandInSandboxRequest {
  readonly sandbox?: "worktree" | "container";
  readonly fixture?: string;
  readonly scenario?: string;
  readonly command_id?: string;
  readonly argv_sha256?: string;
  readonly work_dir?: string;
  readonly timeout_ms?: number;
  readonly signal?: AbortSignalLike;
}

export interface SandboxCommandRunnerConfig {
  readonly repoRoot: string;
  readonly dataDir?: string;
  readonly knownSecrets?: readonly string[];
  readonly useSeatbelt?: boolean;
  readonly requireSeatbelt?: boolean;
  readonly probeSeatbeltFn?: () => WriteConfinement;
  readonly logger?: {
    warn(event: string, fields?: Record<string, unknown>): void;
  };
  readonly pythonBinary?: string;
}

export type RunCommandInSandboxResult =
  | {
      readonly ok: true;
      readonly exit_code: number;
      readonly signal: string | null;
      readonly output_tail: string;
      readonly timedOut?: boolean;
      readonly groupEmpty: boolean;
      readonly tree_hash: string;
      readonly write_confinement?: WriteConfinement;
    }
  | Exclude<RunTrustedCommandResult, { readonly ok: true }>;

interface ParsedManifest {
  readonly name?: unknown;
  readonly allowed_scope?: unknown;
  readonly acceptance?: {
    readonly command_id?: unknown;
    readonly argv?: unknown;
  };
  readonly scenarios?: ReadonlyArray<{
    readonly id?: unknown;
    readonly base_commit?: unknown;
    readonly script?: unknown;
    readonly mock?: unknown;
  }>;
}

const MAX_COMMAND_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_TRUSTED_TIMEOUT_MS = 120_000;
const SAFE_PROCESS_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function isSafeProcessId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    SAFE_PROCESS_ID_RE.test(value) &&
    value !== "." &&
    value !== ".." &&
    !value.includes("..")
  );
}

function isValidCommandTimeoutMs(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 1 &&
    value <= MAX_COMMAND_TIMEOUT_MS
  );
}

const ALLOWED_SANDBOX_REQUEST_KEYS = new Set<string>([
  "sandbox",
  "fixture",
  "scenario",
  "command_id",
  "argv_sha256",
  "work_dir",
  "timeout_ms",
  "signal",
]);

const ALLOWED_TRUSTED_COMMAND_REQUEST_KEYS = new Set<string>([
  "lockEntry",
  "manifestBytes",
  "scenario",
  "command_id",
  "argv_sha256",
  "role",
  "srcDir",
  "sandbox",
  "goalId",
  "taskId",
  "outboxId",
  "custodyOutboxId",
  "custodyMetaDir",
  "goalTaskIds",
  "goalOutboxIds",
  "goalStartedOutboxIds",
  "metaDir",
  "lifecycleRole",
  "timeoutMs",
  "signal",
  "env",
  "includeSelfOutboxInActiveCheck",
  "beforeRelease",
  "afterStarted",
]);

function hasOnlyAllowedSandboxRequestKeys(request: unknown): request is RunCommandInSandboxRequest {
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    return false;
  }
  for (const key of Object.keys(request as Record<string, unknown>)) {
    if (!ALLOWED_SANDBOX_REQUEST_KEYS.has(key)) {
      return false;
    }
  }
  return true;
}

function hasOnlyAllowedTrustedRequestKeys(request: unknown): request is RunTrustedCommandRequest {
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    return false;
  }
  for (const key of Object.keys(request as Record<string, unknown>)) {
    if (!ALLOWED_TRUSTED_COMMAND_REQUEST_KEYS.has(key)) {
      return false;
    }
  }
  return true;
}

function emitDefaultSeatbeltFallbackWarn(event: string, fields?: Record<string, unknown>): void {
  try {
    process.stderr.write(`${JSON.stringify({ level: "warn", event, ...(fields ?? {}) })}\n`);
  } catch {
    // ignore stderr write error
  }
}

interface SandboxFileFact {
  readonly path: string;
  readonly realpath: string | null;
  readonly isSymlink: boolean;
  readonly isFile: boolean;
  readonly text?: string;
}

function isAbsPathStr(p: string): boolean {
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p);
}

function verifyConfinedNonSymlinkEntry(
  trustedRootReal: string,
  targetPath: string,
  expectDir: boolean,
): { readonly ok: true; readonly resolvedPath: string } | { readonly ok: false; readonly symlink: boolean } {
  const absTarget = path.resolve(targetPath);
  const rel = path.relative(trustedRootReal, absTarget);
  if (rel.startsWith("..") || isAbsPathStr(rel)) {
    return { ok: false, symlink: false };
  }
  const segments = rel === "" || rel === "." ? [] : rel.split(path.sep).filter((s) => s.length > 0);
  if (segments.some((s) => s === "." || s === "..")) {
    return { ok: false, symlink: false };
  }
  let cursor = trustedRootReal;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = path.join(cursor, segments[i] ?? "");
    let st: ReturnType<typeof fs.lstatSync>;
    try {
      st = fs.lstatSync(cursor);
    } catch {
      return { ok: false, symlink: false };
    }
    if (st.isSymbolicLink()) {
      return { ok: false, symlink: true };
    }
    const isLast = i === segments.length - 1;
    if (!isLast) {
      if (!st.isDirectory()) return { ok: false, symlink: false };
    } else if (expectDir) {
      if (!st.isDirectory()) return { ok: false, symlink: false };
    } else {
      if (!st.isFile()) return { ok: false, symlink: false };
    }
  }
  try {
    const realLeaf = fs.realpathSync(cursor);
    const prefix = trustedRootReal.endsWith(path.sep) ? trustedRootReal : `${trustedRootReal}${path.sep}`;
    if (realLeaf !== trustedRootReal && !realLeaf.startsWith(prefix)) {
      return { ok: false, symlink: false };
    }
    return { ok: true, resolvedPath: realLeaf };
  } catch {
    return { ok: false, symlink: false };
  }
}

function sandboxConfinedFileFact(fixtureDirReal: string, relRef: string): SandboxFileFact {
  const candidatePath = path.join(fixtureDirReal, relRef);
  if (isAbsPathStr(relRef)) {
    return { path: candidatePath, realpath: null, isSymlink: false, isFile: false };
  }
  const checked = verifyConfinedNonSymlinkEntry(fixtureDirReal, candidatePath, false);
  if (!checked.ok) {
    return { path: candidatePath, realpath: null, isSymlink: checked.symlink, isFile: false };
  }
  return { path: candidatePath, realpath: checked.resolvedPath, isSymlink: false, isFile: true };
}

function gatherSandboxManifestRefs(fixtureDirReal: string, manifest: ParsedManifest): Record<string, SandboxFileFact> {
  const refs: Record<string, SandboxFileFact> = {};
  const scenarios = Array.isArray(manifest.scenarios) ? manifest.scenarios : [];
  for (const sc of scenarios) {
    if (typeof sc.script === "string" && sc.script.length > 0) {
      refs[sc.script] = sandboxConfinedFileFact(fixtureDirReal, sc.script);
    }
    if (typeof sc.mock === "string" && sc.mock.length > 0) {
      const mockFact = sandboxConfinedFileFact(fixtureDirReal, sc.mock);
      refs[sc.mock] = mockFact;
      if (mockFact.isFile && !mockFact.isSymlink && mockFact.realpath) {
        const mockRead = readBoundedRegularFileWithin(fixtureDirReal, mockFact.realpath, MAX_TRUST_FILE_BYTES);
        if (mockRead.ok) {
          try {
            const raw = Buffer.from(mockRead.bytes).toString("utf8").trim();
            refs[sc.mock] = { ...mockFact, text: raw };
            if (raw.startsWith("{")) {
              const obj = JSON.parse(raw) as { patch?: unknown; patches?: unknown };
              if (typeof obj.patch === "string" && obj.patch.length > 0) {
                refs[obj.patch] = sandboxConfinedFileFact(fixtureDirReal, obj.patch);
              }
              if (Array.isArray(obj.patches)) {
                for (const p of obj.patches) {
                  if (typeof p === "string" && p.length > 0) {
                    refs[p] = sandboxConfinedFileFact(fixtureDirReal, p);
                  }
                }
              }
            }
          } catch {
            // Malformed mock JSON will fail downstream trust validation
          }
        }
      }
    }
  }
  return refs;
}

const HEX64_RE = /^[0-9a-f]{64}$/;
const SAFE_FIXTURE_NAME_RE = /^[A-Za-z0-9._-]+$/;
const MAX_TRUST_FILE_BYTES = 1024 * 1024;
const MAX_CAPTURED_STREAM_BYTES = 4 * 1024 * 1024;
const OUTPUT_TAIL_BYTES = 4096;

function resolveCaptureCap(configured: number | undefined): number {
  if (
    typeof configured === "number" &&
    Number.isInteger(configured) &&
    configured >= 256 &&
    configured <= MAX_CAPTURED_STREAM_BYTES
  ) {
    return configured;
  }
  return MAX_CAPTURED_STREAM_BYTES;
}

function utf8CodePointBytes(cp: number): number {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

/**
 * Truncate an ALREADY-REDACTED UTF-8 string to its trailing <= maxBytes bytes
 * strictly on a Unicode code-point boundary (never splits surrogate pairs or UTF-8 sequences).
 */
function tailUtf8Bytes(redactedText: string, maxBytes: number): string {
  if (maxBytes <= 0 || redactedText.length === 0) return "";
  if (Buffer.byteLength(redactedText, "utf8") <= maxBytes) return redactedText;
  let bytes = 0;
  let startIdx = redactedText.length;
  for (let i = redactedText.length - 1; i >= 0; ) {
    let charStart = i;
    const cu = redactedText.charCodeAt(i);
    if (cu >= 0xdc00 && cu <= 0xdfff && i > 0) {
      const prev = redactedText.charCodeAt(i - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) {
        charStart = i - 1;
      }
    }
    const cp = redactedText.codePointAt(charStart) ?? 0;
    const cpBytes = utf8CodePointBytes(cp);
    if (bytes + cpBytes > maxBytes) {
      break;
    }
    bytes += cpBytes;
    startIdx = charStart;
    i = charStart - 1;
  }
  return redactedText.slice(startIdx);
}

function sha256RawBytes(raw: Uint8Array): string {
  const hasher = createHash("sha256") as unknown as {
    update(data: Uint8Array | string): { digest(encoding: "hex"): string };
  };
  return hasher.update(raw).digest("hex");
}

type TrustedAdmissionDenied = {
  readonly ok: false;
  readonly code: "sandbox_unavailable";
  readonly reason: TrustedCommandFailureReason;
};

function failAdmission(reason: TrustedCommandFailureReason): TrustedAdmissionDenied {
  return { ok: false, code: "sandbox_unavailable", reason };
}

function isGroupAliveKernel(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return Boolean((err as { code?: string }).code === "EPERM");
  }
}

function removeSnapshotDirSafely(
  trustedRoot: string,
  snapshotCopyDir: string,
  allowChmod = true,
): void {
  const parent = path.dirname(snapshotCopyDir);
  const toRemove = path.basename(parent).startsWith("cimedic-snap-") ? parent : snapshotCopyDir;
  try {
    safeChmodAndRemoveTreeWithin(trustedRoot, toRemove, { allowChmod });
  } catch {
    // ignore cleanup race / fail-closed refusal
  }
}

const MAX_HINT_SCAN_BYTES = 16 * 1024;

function readHintDirEntriesSafe(dir: string): { readonly ok: true; readonly names: string[] } | { readonly ok: false; readonly missing: boolean } {
  let st: ReturnType<typeof fs.lstatSync>;
  try {
    st = fs.lstatSync(dir);
  } catch (err) {
    return { ok: false, missing: (err as { code?: string }).code === "ENOENT" };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return { ok: false, missing: false };
  }
  try {
    return { ok: true, names: fs.readdirSync(dir) };
  } catch {
    return { ok: false, missing: false };
  }
}

/**
 * R44b ① / C6-SBX-02a[j] / R9-03: Cross-check the Goal's authoritative task/outbox records,
 * lifecycle log (including outboxes that already logged supervisor exit, to catch detached survivors),
 * persisted launcher.json / worker.pid / review.pid records (catching pre-notified Group A/B),
 * AND process marker scans. Fails closed (returns false -> retry) whenever evidence is unreadable,
 * corrupt, ambiguous, or any tagged/live process remains.
 */
export async function checkGoalHasNoActiveProcesses(params: {
  readonly dataDir: string;
  readonly goalId: string;
  readonly excludeOutboxId?: string;
  readonly taskIds?: readonly string[];
  readonly outboxIds?: readonly string[];
  // R19-03 (A1/A2 Imp): outboxes with REAL start/release evidence (`has_worker_started === true` or
  // `spawn_intent_at !== null`). Mere command presence in TaskContext MUST NOT be treated as a start.
  readonly startedOutboxIds?: readonly string[];
  readonly processControl?: ProcessControl;
  readonly pythonBinary?: string;
}): Promise<boolean> {
  const exclude = params.excludeOutboxId;
  const taskSet = new Set<string>(params.taskIds ?? []);
  const startedOutboxSet = new Set<string>();
  for (const oid of params.startedOutboxIds ?? []) {
    if (typeof oid === "string" && oid.length > 0) startedOutboxSet.add(oid);
  }
  const candidateOutboxes = new Set<string>();
  const livePgidsToCheck = new Set<number>();

  // 1. Authoritative Goal/TaskContext outbox IDs
  for (const oid of params.outboxIds ?? []) {
    if (typeof oid === "string" && oid.length > 0 && oid !== exclude) {
      candidateOutboxes.add(oid);
    }
  }

  // 2. Lifecycle log (bounded FD-anchored read; corrupt/symlink/unreadable -> fail closed!)
  const lifeState = readLifecycleStateFromDir(params.dataDir, params.goalId);
  if (lifeState.status === "corrupt") {
    return false;
  }
  if (lifeState.status === "ok") {
    const openByOutbox = new Map<string, { pgid: number; closed: boolean }>();
    for (const row of lifeState.records) {
      if (row.task_id) taskSet.add(row.task_id);
      if (!row.outbox_id || row.outbox_id === exclude) continue;
      // R9-03 (A1 #3): ALWAYS include every seen outbox_id in marker scan — even after supervisor exit —
      // because supervisor exit only proves original Group B is empty, not detached CIMEDIC_OUTBOX_ID survivors!
      candidateOutboxes.add(row.outbox_id);
      if (row.kind === "notified" || row.kind === "start" || row.kind === "signal") {
        openByOutbox.set(row.outbox_id, { pgid: row.pgid ?? 0, closed: false });
      } else if (row.kind === "exit" && row.source === "supervisor") {
        const existing = openByOutbox.get(row.outbox_id);
        if (existing) existing.closed = true;
      }
    }
    for (const info of openByOutbox.values()) {
      if (!info.closed && info.pgid > 1) {
        livePgidsToCheck.add(info.pgid);
      }
    }
  }

  // 3. Cross-check host-owned `.host-run-state/`, lifecycle notified/start records, AND persisted
  //    launcher.json / worker.pid / review.pid / descendants.jsonl across workspaces/ and reviews/ so
  //    sibling Tasks with durable release evidence, missing `.cimedic/<outbox_id>`, or live clean-env
  //    descendants ALWAYS block Goal clean-slate (R14-03, R16-03, R16-04)!
  const siblingCustodyTargets = new Map<
    string,
    {
      readonly metaDir: string;
      outboxId: string;
      custodyArmed: boolean;
      fromTaskContext: boolean;
      roleHint?: "worker" | "review";
      expectedRootPid?: number;
      hostWriteConfinement: "seatbelt" | "none";
    }
  >();

  // 2b. R16-03 / R16-04 (A1 C3/C4, A2 C2/C3): Read host-owned `.host-run-state/` records for this Goal!
  //     Even if a child deleted the entire `<workspace>/.cimedic/<outbox_id>` directory, every released run
  //     is registered here with `custodyArmed: true` and authoritative host-owned `write_confinement`!
  const hostStates = listHostRunStatesForGoal(params.dataDir, params.goalId);
  if (!hostStates.ok) {
    return false;
  }
  for (const hrec of hostStates.records) {
    if (exclude !== undefined && hrec.outbox_id === exclude) continue;
    taskSet.add(hrec.task_id);
    candidateOutboxes.add(hrec.outbox_id);
    if (hrec.pgid_A !== undefined && hrec.pgid_A > 1 && isGroupAliveKernel(hrec.pgid_A)) return false;
    if (hrec.launcher_pid !== undefined && hrec.launcher_pid > 1 && isGroupAliveKernel(hrec.launcher_pid)) return false;
    if (hrec.pgid_B !== undefined && hrec.pgid_B > 1 && isGroupAliveKernel(hrec.pgid_B)) return false;
    const resolvedMetaDir = path.resolve(hrec.meta_dir);
    siblingCustodyTargets.set(resolvedMetaDir, {
      metaDir: resolvedMetaDir,
      outboxId: hrec.outbox_id,
      custodyArmed: hrec.released === true,
      fromTaskContext: false,
      ...(hrec.role === "review" ? { roleHint: "review" as const } : { roleHint: "worker" as const }),
      ...(hrec.leader_pid !== undefined ? { expectedRootPid: hrec.leader_pid } : {}),
      // R17-01 / R18-02: Cross-process disk trust derives solely from verified host_seal_hmac (diskSealVerified)!
      hostWriteConfinement: "none",
    });
  }

  // 2c. Lifecycle notified/start records ALSO prove a real launch was released for this Goal even if
  //     `.cimedic/<outbox_id>` was subsequently deleted!
  if (lifeState.status === "ok") {
    for (const row of lifeState.records) {
      if (!row.outbox_id || row.outbox_id === exclude || !row.task_id) continue;
      if (row.kind !== "notified" && row.kind !== "start") continue;
      if (row.role !== "worker" && row.role !== "review") continue;
      const bucket = row.role === "review" ? "reviews" : "workspaces";
      const metaDir =
        row.role === "review" && isReviewHeadCustodyOutboxId(row.outbox_id)
          ? path.resolve(
              path.join(
                params.dataDir,
                bucket,
                row.task_id,
                ".cimedic",
                row.outbox_id.slice(0, -REVIEW_HEAD_CUSTODY_SUFFIX.length),
                REVIEW_HEAD_PHASE_DIRNAME,
              ),
            )
          : path.resolve(path.join(params.dataDir, bucket, row.task_id, ".cimedic", row.outbox_id));
      const existing = siblingCustodyTargets.get(metaDir);
      if (existing) {
        existing.custodyArmed = true;
      } else {
        siblingCustodyTargets.set(metaDir, {
          metaDir,
          outboxId: row.outbox_id,
          custodyArmed: true,
          fromTaskContext: false,
          roleHint: row.role,
          hostWriteConfinement: "none",
        });
      }
    }
  }

  for (const bucket of ["workspaces", "reviews"] as const) {
    const bucketDir = path.join(params.dataDir, bucket);
    const taskDirs = readHintDirEntriesSafe(bucketDir);
    if (!taskDirs.ok) {
      if (!taskDirs.missing) return false; // symlink or unreadable workspaces/reviews root -> fail closed
      continue;
    }
    for (const taskDirName of taskDirs.names) {
      const cimedicDir = path.join(bucketDir, taskDirName, ".cimedic");
      const outboxDirs = readHintDirEntriesSafe(cimedicDir);
      if (!outboxDirs.ok) {
        if (!outboxDirs.missing && taskSet.has(taskDirName)) {
          return false; // poisoned .cimedic for a task of this Goal -> fail closed
        }
        continue;
      }
      for (const outboxDirName of outboxDirs.names) {
        if (exclude !== undefined && outboxDirName === exclude) continue;
        const metaDir = path.resolve(path.join(cimedicDir, outboxDirName));
        const hintFiles = bucket === "workspaces" ? ["launcher.json", "worker.pid"] : ["launcher.json", "review.pid"];
        let sawBelongsToGoal = taskSet.has(taskDirName) || candidateOutboxes.has(outboxDirName);
        for (const fileName of hintFiles) {
          const hintPath = path.join(metaDir, fileName);
          const read = readBoundedRegularFileWithin(params.dataDir, hintPath, MAX_HINT_SCAN_BYTES);
          if (!read.ok) {
            if (read.code === "ENOENT") continue;
            // Corrupt/symlink/non-regular hint inside a task/outbox of this Goal -> fail closed!
            if (taskSet.has(taskDirName) || candidateOutboxes.has(outboxDirName)) {
              return false;
            }
            continue;
          }
          let parsed: {
            goal_id?: unknown;
            outbox_id?: unknown;
            launcher_pid?: unknown;
            pgid_A?: unknown;
            pgid_B?: unknown;
            leader_pid?: unknown;
            custody_armed?: unknown;
            write_confinement?: unknown;
          };
          try {
            parsed = JSON.parse(Buffer.from(read.bytes).toString("utf8")) as typeof parsed;
          } catch {
            if (taskSet.has(taskDirName) || candidateOutboxes.has(outboxDirName)) {
              return false;
            }
            continue;
          }
          const recGoalId = typeof parsed.goal_id === "string" ? parsed.goal_id : undefined;
          const recOutboxId = typeof parsed.outbox_id === "string" ? parsed.outbox_id : outboxDirName;
          if (exclude !== undefined && recOutboxId === exclude) continue;
          if (recGoalId !== undefined && recGoalId !== params.goalId) {
            sawBelongsToGoal = false;
            continue;
          }

          const belongsToGoal =
            recGoalId === params.goalId ||
            taskSet.has(taskDirName) ||
            candidateOutboxes.has(outboxDirName) ||
            candidateOutboxes.has(recOutboxId);

          const pgidA = typeof parsed.pgid_A === "number" && Number.isInteger(parsed.pgid_A) ? parsed.pgid_A : 0;
          const launcherPid =
            typeof parsed.launcher_pid === "number" && Number.isInteger(parsed.launcher_pid) ? parsed.launcher_pid : 0;
          const pgidB = typeof parsed.pgid_B === "number" && Number.isInteger(parsed.pgid_B) ? parsed.pgid_B : 0;
          const leaderPid =
            typeof parsed.leader_pid === "number" && Number.isInteger(parsed.leader_pid) && parsed.leader_pid > 1
              ? parsed.leader_pid
              : undefined;

          if (belongsToGoal) {
            sawBelongsToGoal = true;
            candidateOutboxes.add(outboxDirName);
            if (recOutboxId) candidateOutboxes.add(recOutboxId);
            const prev = siblingCustodyTargets.get(metaDir) ?? {
              metaDir,
              outboxId: recOutboxId || outboxDirName,
              custodyArmed: false,
              fromTaskContext: false,
              roleHint: bucket === "reviews" ? ("review" as const) : ("worker" as const),
              hostWriteConfinement: "none" as const,
            };
            if (recOutboxId) prev.outboxId = recOutboxId;
            if (parsed.custody_armed === true) prev.custodyArmed = true;
            if (leaderPid !== undefined) prev.expectedRootPid = leaderPid;
            // R16-03: NEVER trust parsed.write_confinement from child-writable worker.pid/launcher.json!
            siblingCustodyTargets.set(metaDir, prev);
            if (pgidA > 1 && isGroupAliveKernel(pgidA)) return false;
            if (launcherPid > 1 && isGroupAliveKernel(launcherPid)) return false;
            if (pgidB > 1 && isGroupAliveKernel(pgidB)) return false;
          } else if (recGoalId === undefined) {
            // Legacy hint missing goal_id: if its recorded PGID is currently live in kernel, fail closed unless outbox scan proves unrelated
            if (
              (pgidA > 1 && isGroupAliveKernel(pgidA)) ||
              (pgidB > 1 && isGroupAliveKernel(pgidB))
            ) {
              candidateOutboxes.add(recOutboxId);
            }
          }
        }
        if (sawBelongsToGoal && !siblingCustodyTargets.has(metaDir)) {
          siblingCustodyTargets.set(metaDir, {
            metaDir,
            outboxId: outboxDirName,
            custodyArmed: false,
            fromTaskContext: false,
            roleHint: bucket === "reviews" ? "review" : "worker",
            hostWriteConfinement: "none",
          });
        }
        if (bucket === "reviews" && sawBelongsToGoal && reviewHeadPhaseArtifactsPresent(params.dataDir, metaDir, outboxDirName)) {
          const headMetaDir = path.resolve(path.join(metaDir, REVIEW_HEAD_PHASE_DIRNAME));
          const headOutboxId = reviewHeadCustodyOutboxId(outboxDirName);
          let headBelongsToGoal: boolean = sawBelongsToGoal;
          for (const fileName of ["launcher.json", "review.pid"] as const) {
            const hintPath = path.join(headMetaDir, fileName);
            const read = readBoundedRegularFileWithin(params.dataDir, hintPath, MAX_HINT_SCAN_BYTES);
            if (!read.ok) {
              if (read.code === "ENOENT") continue;
              if (headBelongsToGoal) return false;
              continue;
            }
            let parsed: {
              goal_id?: unknown;
              outbox_id?: unknown;
              launcher_pid?: unknown;
              pgid_A?: unknown;
              pgid_B?: unknown;
              leader_pid?: unknown;
              custody_armed?: unknown;
            };
            try {
              parsed = JSON.parse(Buffer.from(read.bytes).toString("utf8")) as typeof parsed;
            } catch {
              if (headBelongsToGoal) return false;
              continue;
            }
            const recGoalId = typeof parsed.goal_id === "string" ? parsed.goal_id : undefined;
            const recOutboxId = typeof parsed.outbox_id === "string" ? parsed.outbox_id : headOutboxId;
            if (exclude !== undefined && recOutboxId === exclude) continue;
            if (recGoalId !== undefined && recGoalId !== params.goalId) {
              headBelongsToGoal = false;
              continue;
            }
            const belongsToGoal =
              recGoalId === params.goalId ||
              taskSet.has(taskDirName) ||
              candidateOutboxes.has(outboxDirName) ||
              candidateOutboxes.has(recOutboxId) ||
              candidateOutboxes.has(headOutboxId);
            const pgidA = typeof parsed.pgid_A === "number" && Number.isInteger(parsed.pgid_A) ? parsed.pgid_A : 0;
            const launcherPid =
              typeof parsed.launcher_pid === "number" && Number.isInteger(parsed.launcher_pid)
                ? parsed.launcher_pid
                : 0;
            const pgidB = typeof parsed.pgid_B === "number" && Number.isInteger(parsed.pgid_B) ? parsed.pgid_B : 0;
            const leaderPid =
              typeof parsed.leader_pid === "number" && Number.isInteger(parsed.leader_pid) && parsed.leader_pid > 1
                ? parsed.leader_pid
                : undefined;
            if (belongsToGoal) {
              headBelongsToGoal = true;
              candidateOutboxes.add(headOutboxId);
              if (recOutboxId) candidateOutboxes.add(recOutboxId);
              const prev = siblingCustodyTargets.get(headMetaDir) ?? {
                metaDir: headMetaDir,
                outboxId: headOutboxId,
                custodyArmed: false,
                fromTaskContext: false,
                roleHint: "review" as const,
                hostWriteConfinement: "none" as const,
              };
              if (recOutboxId) prev.outboxId = recOutboxId;
              if (parsed.custody_armed === true) prev.custodyArmed = true;
              if (leaderPid !== undefined) prev.expectedRootPid = leaderPid;
              siblingCustodyTargets.set(headMetaDir, prev);
              if (pgidA > 1 && isGroupAliveKernel(pgidA)) return false;
              if (launcherPid > 1 && isGroupAliveKernel(launcherPid)) return false;
              if (pgidB > 1 && isGroupAliveKernel(pgidB)) return false;
            } else if (recGoalId === undefined) {
              if (
                (pgidA > 1 && isGroupAliveKernel(pgidA)) ||
                (pgidB > 1 && isGroupAliveKernel(pgidB))
              ) {
                candidateOutboxes.add(recOutboxId);
              }
            }
          }
          if (headBelongsToGoal && !siblingCustodyTargets.has(headMetaDir)) {
            siblingCustodyTargets.set(headMetaDir, {
              metaDir: headMetaDir,
              outboxId: headOutboxId,
              custodyArmed: false,
              fromTaskContext: false,
              roleHint: "review",
              hostWriteConfinement: "none",
            });
          }
          if (headBelongsToGoal) {
            candidateOutboxes.add(headOutboxId);
          }
        }
      }
    }
  }

  for (const pgid of livePgidsToCheck) {
    if (isGroupAliveKernel(pgid)) {
      return false;
    }
  }

  const pc =
    params.processControl ??
    createProcessControl(params.pythonBinary !== undefined ? { pythonBinary: params.pythonBinary } : undefined);

  // R18-03 (A1 #3, A2 #2): Collect ALL known outboxes for the Goal (union of authoritative
  // TaskContext `params.outboxIds`, `.host-run-state/*.json`, lifecycle, and `.cimedic/*` dirs) so an
  // outbox known only via `TaskContext.outboxIds` STILL undergoes full `evaluateReleaseEvidence` +
  // `readTrackedDescendants({ requireLedger: true, requireDrained: true })` BEFORE admitting snapshots!
  const runtime = createFsExecutionRuntime(params.dataDir);
  const taskCtxOutboxSet = new Set<string>();
  for (const oid of params.outboxIds ?? []) {
    if (typeof oid === "string" && oid.length > 0 && oid !== exclude) {
      taskCtxOutboxSet.add(oid);
    }
  }
  const coveredOutboxes = new Set<string>();
  for (const target of siblingCustodyTargets.values()) {
    coveredOutboxes.add(target.outboxId);
    if (taskCtxOutboxSet.has(target.outboxId)) {
      target.fromTaskContext = true;
    }
  }
  for (const oid of taskCtxOutboxSet) {
    if (coveredOutboxes.has(oid)) continue;
    const directHost = runtime.readHostRunState?.(oid);
    if (directHost?.status === "corrupt") {
      return false;
    }
    if (directHost?.status === "ok") {
      const hrec = directHost.record;
      if (hrec.pgid_A !== undefined && hrec.pgid_A > 1 && isGroupAliveKernel(hrec.pgid_A)) return false;
      if (hrec.launcher_pid !== undefined && hrec.launcher_pid > 1 && isGroupAliveKernel(hrec.launcher_pid)) return false;
      if (hrec.pgid_B !== undefined && hrec.pgid_B > 1 && isGroupAliveKernel(hrec.pgid_B)) return false;
      const resolvedMeta = path.resolve(hrec.meta_dir);
      siblingCustodyTargets.set(resolvedMeta, {
        metaDir: resolvedMeta,
        outboxId: oid,
        custodyArmed: hrec.released === true,
        fromTaskContext: true,
        roleHint: hrec.role === "review" ? "review" : "worker",
        ...(hrec.leader_pid !== undefined ? { expectedRootPid: hrec.leader_pid } : {}),
        hostWriteConfinement: "none",
      });
      continue;
    }
    const headHostState = runtime.readHostRunState?.(reviewHeadCustodyOutboxId(oid));
    if (headHostState?.status === "corrupt") {
      return false;
    }
    if (headHostState?.status === "ok") {
      const hrec = headHostState.record;
      if (hrec.pgid_A !== undefined && hrec.pgid_A > 1 && isGroupAliveKernel(hrec.pgid_A)) return false;
      if (hrec.launcher_pid !== undefined && hrec.launcher_pid > 1 && isGroupAliveKernel(hrec.launcher_pid)) return false;
      if (hrec.pgid_B !== undefined && hrec.pgid_B > 1 && isGroupAliveKernel(hrec.pgid_B)) return false;
      const resolvedMeta = path.resolve(hrec.meta_dir);
      siblingCustodyTargets.set(resolvedMeta, {
        metaDir: resolvedMeta,
        outboxId: reviewHeadCustodyOutboxId(oid),
        custodyArmed: hrec.released === true,
        fromTaskContext: true,
        roleHint: "review",
        ...(hrec.leader_pid !== undefined ? { expectedRootPid: hrec.leader_pid } : {}),
        hostWriteConfinement: "none",
      });
    }
    // Not in `.host-run-state` or any scanned `.cimedic/*` dir: register a missing-metaDir target
    // so custody verification runs and fails closed when the command REALLY started but the ledger is absent.
    const syntheticMetaDir = path.resolve(path.join(params.dataDir, "workspaces", "_taskctx", ".cimedic", oid));
    siblingCustodyTargets.set(`taskctx:${oid}`, {
      metaDir: syntheticMetaDir,
      outboxId: oid,
      custodyArmed: false,
      fromTaskContext: true,
      roleHint: "worker",
      hostWriteConfinement: "none",
    });
  }

  // R14-03 / R16-03 / R16-04 / R17-01 / R17-02 / R18-03: Verify every sibling Task/Review
  // release evidence (using unified evaluateReleaseEvidence) and custody ledger (descendants.jsonl)
  // so any released/started/armed/corrupt run or live clean-env descendant ALWAYS blocks Goal clean-slate!
  if (siblingCustodyTargets.size > 0) {
    for (const target of siblingCustodyTargets.values()) {
      const hostRunState = runtime.readHostRunState?.(target.outboxId);
      const metaDirExists = runtime.hasMetaDir ? runtime.hasMetaDir(target.metaDir) : false;
      const releaseAuthState = metaDirExists ? runtime.readReleaseAuthState?.(target.metaDir) : { status: "missing" as const };
      const pidState = metaDirExists
        ? target.roleHint === "review"
          ? runtime.readReviewPidState?.(target.metaDir)
          : runtime.readWorkerPidState?.(target.metaDir)
        : { status: "missing" as const };
      const launcherState = metaDirExists
        ? runtime.readLauncherRecordState?.(target.metaDir)
        : { status: "missing" as const };
      const verdict = evaluateReleaseEvidence({
        ...(hostRunState !== undefined ? { hostRunState } : {}),
        ...(pidState !== undefined ? { pidState } : {}),
        ...(launcherState !== undefined ? { launcherState } : {}),
        ...(releaseAuthState !== undefined ? { releaseAuthState } : {}),
        lifecycleReleased: target.custodyArmed,
        // R19-03 (A1/A2 Imp): a command that merely EXISTS in TaskContext is NOT a start. Only real
        // start/release evidence (`has_worker_started` / `spawn_intent_at`) counts, so a never-started
        // command never blocks snapshot admission while started commands missing ledgers fail closed.
        hasStartedEvent: target.fromTaskContext && startedOutboxSet.has(target.outboxId),
        metaDirExists,
      });
      if (verdict.hostStateCorrupt || verdict.releaseAuthCorrupt) {
        return false;
      }
      const requireCustody = target.custodyArmed || verdict.custodyRequired;
      const snap = runtime.readTrackedDescendants!(target.metaDir, {
        outboxId: target.outboxId,
        ...(target.expectedRootPid !== undefined ? { expectedRootPid: target.expectedRootPid } : {}),
        writeConfinement: target.hostWriteConfinement,
        requireLedger: requireCustody,
        requireDrained: true,
      });
      const diskLedgerTrusted = snap.keySource === "disk" && snap.diskSealVerified === true;
      const untrustedSiblingLedger =
        (snap.keySource === "disk" && !diskLedgerTrusted) ||
        (target.hostWriteConfinement === "none" &&
          snap.keySource !== undefined &&
          snap.keySource !== "memory" &&
          !diskLedgerTrusted);
      if (
        untrustedSiblingLedger ||
        snap.corrupt ||
        snap.missing ||
        snap.unauthenticated ||
        snap.trackErr ||
        (requireCustody && snap.drained !== true)
      ) {
        return false;
      }
      for (const entry of snap.entries) {
        let alive = false;
        try {
          if (pc.isPidAlive) {
            alive = await pc.isPidAlive(entry.pid);
          } else {
            try {
              process.kill(entry.pid, 0);
              alive = true;
            } catch (err) {
              alive = (err as { code?: string }).code === "EPERM";
            }
          }
        } catch {
          return false;
        }
        if (!alive) continue;
        if (!isSubsecondStartTime(entry.start_time)) {
          return false;
        }
        if (!pc.readProcStartTime) {
          return false;
        }
        let liveStart: string | null = null;
        try {
          liveStart = await pc.readProcStartTime(entry.pid, { timeoutMs: 500 });
        } catch {
          liveStart = null;
        }
        if (liveStart === null) {
          let stillAlive = true;
          try {
            stillAlive = pc.isPidAlive ? await pc.isPidAlive(entry.pid) : true;
          } catch {
            stillAlive = true;
          }
          if (!stillAlive) continue;
          return false;
        }
        if (!isSubsecondStartTime(liveStart)) {
          return false;
        }
        if (liveStart === entry.start_time) {
          return false;
        }
      }
    }
  }
  for (const oid of candidateOutboxes) {
    try {
      let scanned = await pc.scanByOutbox(oid);
      for (let retry = 0; retry < 3; retry += 1) {
        if (scanned.length === 0 || scanned.some((p) => p.hasEnvMarker || p.envReadable)) break;
        // Retry briefly ONLY when transient unreadable processes appeared with zero marker match
        await new Promise<void>((r) => setTimeout(r, 60));
        scanned = await pc.scanByOutbox(oid);
      }
      if (scanned.length > 0) return false;
    } catch {
      // Fail closed whenever active-process marker scan fails or times out
      return false;
    }
  }
  return true;
}

interface ValidatedTrustedAdmission {
  readonly ok: true;
  readonly lockEntry: TrustedLockEntry;
  readonly scenario: string;
  readonly argv: readonly string[];
  readonly srcDir: string;
  readonly matchedRole: "base" | "head";
  readonly verifiedTreeHash: string;
}

function validateTrustedCommandAdmission(
  request: RunTrustedCommandRequest,
): ValidatedTrustedAdmission | TrustedAdmissionDenied {
  if (request.sandbox !== undefined && request.sandbox !== "worktree") {
    return failAdmission("container_not_implemented");
  }

  const lockEntry = request.lockEntry;
  if (
    !lockEntry ||
    typeof lockEntry !== "object" ||
    typeof lockEntry.manifest_sha256 !== "string" ||
    !HEX64_RE.test(lockEntry.manifest_sha256)
  ) {
    return failAdmission("missing_lock_entry");
  }

  if (request.manifestBytes === undefined) {
    return failAdmission("manifest_invalid");
  }
  const rawBytes =
    typeof request.manifestBytes === "string"
      ? Buffer.from(request.manifestBytes, "utf8")
      : request.manifestBytes;
  const manifestDigest = sha256RawBytes(rawBytes);
  if (manifestDigest !== lockEntry.manifest_sha256) {
    return failAdmission("manifest_changed");
  }
  const manifestText = Buffer.from(rawBytes).toString("utf8");

  let manifest: ParsedManifest;
  try {
    const parsed = JSON.parse(manifestText) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return failAdmission("manifest_invalid");
    }
    manifest = parsed as ParsedManifest;
  } catch {
    return failAdmission("manifest_invalid");
  }

  const scenarios = Array.isArray(manifest.scenarios) ? manifest.scenarios : [];
  const lockScenarios = Array.isArray(lockEntry.scenarios) ? lockEntry.scenarios : [];
  if (
    typeof request.scenario !== "string" ||
    request.scenario.length === 0 ||
    !scenarios.some((s) => s && s.id === request.scenario) ||
    !lockScenarios.some((s) => s && s.id === request.scenario)
  ) {
    return failAdmission("unknown_scenario");
  }

  const acceptance = manifest.acceptance;
  if (!acceptance || typeof acceptance !== "object" || typeof acceptance.command_id !== "string") {
    return failAdmission("manifest_invalid");
  }
  // R5-05 (A1 #6 / R44a② / C6-SBX-02a[h]): BOTH unknown command_id AND mismatched argv_sha256 return argv_mismatch
  if (typeof request.command_id !== "string" || acceptance.command_id !== request.command_id) {
    return failAdmission("argv_mismatch");
  }

  const argv = acceptance.argv;
  if (
    !Array.isArray(argv) ||
    argv.length === 0 ||
    !argv.every((item): item is string => typeof item === "string" && item.length > 0)
  ) {
    return failAdmission("manifest_invalid");
  }

  const expectedArgvSha256 = payloadSha256(argv);
  if (typeof request.argv_sha256 !== "string" || request.argv_sha256 !== expectedArgvSha256) {
    return failAdmission("argv_mismatch");
  }

  // R5-05 (A1 #6): srcDir is mandatory — fail closed with tree_mismatch when omitted/empty
  if (typeof request.srcDir !== "string" || request.srcDir.length === 0) {
    return failAdmission("tree_mismatch");
  }

  // D-6 dual-role tree admission (C6-SBX-02a[e, f]): accept a tree if it matches base_tree OR trusted_trees!
  const primaryRole: "base" | "head" = request.role === "head" ? "head" : "base";
  const alternateRole: "base" | "head" = primaryRole === "head" ? "base" : "head";
  let matchedRole: "base" | "head" | null = null;
  if (
    verifyWorkCopy(
      lockEntry as Parameters<typeof verifyWorkCopy>[0],
      request.scenario,
      request.srcDir,
      primaryRole,
    ).ok
  ) {
    matchedRole = primaryRole;
  } else if (
    verifyWorkCopy(
      lockEntry as Parameters<typeof verifyWorkCopy>[0],
      request.scenario,
      request.srcDir,
      alternateRole,
    ).ok
  ) {
    matchedRole = alternateRole;
  }
  if (matchedRole === null) {
    return failAdmission("tree_mismatch");
  }

  const verifiedTreeHash = computeDirectoryTreeHashSync(request.srcDir);
  if (!/^[0-9a-f]{40}$/.test(verifiedTreeHash)) {
    return failAdmission("tree_mismatch");
  }

  return {
    ok: true,
    lockEntry,
    scenario: request.scenario,
    argv,
    srcDir: request.srcDir,
    matchedRole,
    verifiedTreeHash,
  };
}

type SandboxTrustResolution =
  | {
      readonly ok: true;
      readonly lockEntry: TrustedLockEntry;
      readonly manifestBytes: Uint8Array;
    }
  | {
      readonly ok: false;
      readonly reason: TrustedCommandFailureReason;
    };

interface HostTrustRootSpec {
  readonly repoRoot?: string;
  readonly fixturesRoot?: string;
  readonly trustedLockPath?: string;
}

function resolveSandboxTrustInputs(
  request: RunCommandInSandboxRequest,
  hostTrustSpec: string | HostTrustRootSpec,
): SandboxTrustResolution {
  // R11-02 / R14-01 (A1 C1 / A2 #1 / D-11 / C1-CON-15): Enforce strict 8-field D-11 request allowlist before touching
  // TRUSTED.lock, snapshot, or launcher; ONLY host-bound <repoRoot>/fixtures/TRUSTED.lock (or confined host fixturesRoot) is trusted!
  if (!hasOnlyAllowedSandboxRequestKeys(request)) {
    return { ok: false, reason: "invalid_request" };
  }

  if (typeof request.fixture !== "string" || !SAFE_FIXTURE_NAME_RE.test(request.fixture)) {
    return { ok: false, reason: "missing_lock_entry" };
  }

  const spec: HostTrustRootSpec =
    typeof hostTrustSpec === "string" ? { repoRoot: hostTrustSpec } : hostTrustSpec;
  const rawRepoRoot = typeof spec.repoRoot === "string" ? spec.repoRoot.trim() : "";
  const rawFixturesRoot = typeof spec.fixturesRoot === "string" ? spec.fixturesRoot.trim() : "";
  const rawTrustedLockPath = typeof spec.trustedLockPath === "string" ? spec.trustedLockPath.trim() : "";
  if (!rawRepoRoot && !rawFixturesRoot) {
    return { ok: false, reason: "missing_lock_entry" };
  }

  let realRepoRoot: string;
  let realFixturesRoot: string;
  let lockPath: string;
  try {
    if (rawRepoRoot) {
      realRepoRoot = fs.realpathSync(rawRepoRoot);
      const fixturesCandidate = rawFixturesRoot
        ? path.resolve(rawFixturesRoot)
        : path.join(realRepoRoot, "fixtures");
      const rootChecked = verifyConfinedNonSymlinkEntry(realRepoRoot, fixturesCandidate, true);
      if (!rootChecked.ok) {
        return { ok: false, reason: "missing_lock_entry" };
      }
      realFixturesRoot = rootChecked.resolvedPath;
    } else {
      const fxSt = fs.lstatSync(rawFixturesRoot);
      if (fxSt.isSymbolicLink() || !fxSt.isDirectory()) {
        return { ok: false, reason: "missing_lock_entry" };
      }
      realFixturesRoot = fs.realpathSync(rawFixturesRoot);
      realRepoRoot = path.dirname(realFixturesRoot);
    }
    if (rawTrustedLockPath) {
      const lockChecked = verifyConfinedNonSymlinkEntry(realRepoRoot, path.resolve(rawTrustedLockPath), false);
      if (!lockChecked.ok) {
        return { ok: false, reason: "missing_lock_entry" };
      }
      lockPath = lockChecked.resolvedPath;
    } else {
      lockPath = path.join(realFixturesRoot, "TRUSTED.lock");
    }
  } catch {
    return { ok: false, reason: "missing_lock_entry" };
  }

  const lockRead = readBoundedRegularFileWithin(realRepoRoot, lockPath, MAX_TRUST_FILE_BYTES);
  if (!lockRead.ok) {
    return { ok: false, reason: "missing_lock_entry" };
  }
  let lockEntry: TrustedLockEntry | null = null;
  try {
    const parsed = JSON.parse(Buffer.from(lockRead.bytes).toString("utf8")) as {
      entries?: TrustedLockEntry[];
      fixtures?: Record<string, TrustedLockEntry> | TrustedLockEntry[];
    };
    if (Array.isArray(parsed.entries)) {
      lockEntry = parsed.entries.find((e) => e.name === request.fixture) ?? null;
    } else if (Array.isArray(parsed.fixtures)) {
      lockEntry = parsed.fixtures.find((e) => e.name === request.fixture) ?? null;
    } else if (parsed.fixtures && typeof parsed.fixtures === "object") {
      lockEntry = parsed.fixtures[request.fixture] ?? null;
    }
  } catch {
    lockEntry = null;
  }
  if (!lockEntry || typeof lockEntry.manifest_sha256 !== "string" || !HEX64_RE.test(lockEntry.manifest_sha256)) {
    return { ok: false, reason: "missing_lock_entry" };
  }

  const fixtureDirChecked = verifyConfinedNonSymlinkEntry(
    realFixturesRoot,
    path.join(realFixturesRoot, request.fixture),
    true,
  );
  if (!fixtureDirChecked.ok) {
    return { ok: false, reason: "manifest_invalid" };
  }
  const fixtureDirReal = fixtureDirChecked.resolvedPath;
  const manifestFact = sandboxConfinedFileFact(fixtureDirReal, "cimedic.json");
  if (!manifestFact.isFile || manifestFact.isSymlink || !manifestFact.realpath) {
    return { ok: false, reason: "manifest_invalid" };
  }
  const manifestRead = readBoundedRegularFileWithin(fixtureDirReal, manifestFact.realpath, MAX_TRUST_FILE_BYTES);
  if (!manifestRead.ok) {
    return { ok: false, reason: "manifest_invalid" };
  }
  const manifestBytes = manifestRead.bytes;
  if (sha256RawBytes(manifestBytes) !== lockEntry.manifest_sha256) {
    return { ok: false, reason: "manifest_changed" };
  }
  const manifestText = Buffer.from(manifestBytes).toString("utf8");

  let manifest: ParsedManifest;
  try {
    const parsed = JSON.parse(manifestText) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, reason: "manifest_invalid" };
    }
    manifest = parsed as ParsedManifest;
  } catch {
    return { ok: false, reason: "manifest_invalid" };
  }

  const lockScenarios = Array.isArray(lockEntry.scenarios) ? lockEntry.scenarios : [];
  const lockScenario = lockScenarios.find((s) => s && s.id === request.scenario);
  if (typeof request.scenario !== "string" || request.scenario.length === 0 || !lockScenario) {
    return { ok: false, reason: "unknown_scenario" };
  }
  const allowedScope = Array.isArray(manifest.allowed_scope)
    ? manifest.allowed_scope.filter((x): x is string => typeof x === "string" && x.length > 0)
    : [];
  const refs = gatherSandboxManifestRefs(fixtureDirReal, manifest);

  // Run FULL C1 resolveTrustedTarget against host-bound repoRoot + fixturesRoot + TRUSTED.lock + confined refs!
  const resolved = resolveTrustedTarget(
    {
      target: {
        fixture: request.fixture,
        scenario: request.scenario,
        base_commit: typeof lockScenario.base_commit === "string" ? lockScenario.base_commit : "",
        allowed_scope: allowedScope,
      },
      acceptance: {
        command_id: typeof request.command_id === "string" ? request.command_id : "",
      },
    },
    manifestText,
    lockEntry as Parameters<typeof resolveTrustedTarget>[2],
    {
      repoRoot: realRepoRoot,
      fixturesRoot: realFixturesRoot,
      manifest: manifestFact,
      refs,
    },
  );
  if (!("argv_sha256" in resolved) || resolved.origin !== "fixture") {
    const c1Code = "code" in resolved ? String(resolved.code) : "manifest_invalid";
    if (c1Code.includes("command") || c1Code.includes("argv")) {
      return { ok: false, reason: "argv_mismatch" };
    }
    if (c1Code.includes("scenario")) {
      return { ok: false, reason: "unknown_scenario" };
    }
    if (c1Code.includes("manifest_sha") || c1Code.includes("changed") || c1Code.includes("drift")) {
      return { ok: false, reason: "manifest_changed" };
    }
    return { ok: false, reason: "manifest_invalid" };
  }
  if (typeof request.argv_sha256 !== "string" || resolved.argv_sha256 !== request.argv_sha256) {
    return { ok: false, reason: "argv_mismatch" };
  }
  return { ok: true, lockEntry, manifestBytes };
}

function verifyAdmissionAgainstHostTrustRoot(
  request: RunTrustedCommandRequest,
  admission: ValidatedTrustedAdmission,
  hostTrustSpec: HostTrustRootSpec,
): ValidatedTrustedAdmission | TrustedAdmissionDenied {
  let manifestName = typeof admission.lockEntry.name === "string" ? admission.lockEntry.name : "";
  if (!manifestName && request.manifestBytes !== undefined) {
    try {
      const rawText =
        typeof request.manifestBytes === "string"
          ? request.manifestBytes
          : Buffer.from(request.manifestBytes).toString("utf8");
      const parsed = JSON.parse(rawText) as { name?: unknown };
      if (typeof parsed?.name === "string") {
        manifestName = parsed.name;
      }
    } catch {
      manifestName = "";
    }
  }
  if (!manifestName || !SAFE_FIXTURE_NAME_RE.test(manifestName)) {
    return failAdmission("missing_lock_entry");
  }
  const hostTrust = resolveSandboxTrustInputs(
    {
      sandbox: request.sandbox ?? "worktree",
      fixture: manifestName,
      scenario: admission.scenario,
      ...(request.command_id !== undefined ? { command_id: request.command_id } : {}),
      ...(request.argv_sha256 !== undefined ? { argv_sha256: request.argv_sha256 } : {}),
    },
    hostTrustSpec,
  );
  if (!hostTrust.ok) {
    return failAdmission(hostTrust.reason);
  }
  // Ensure caller manifestBytes matches the host-verified manifest digest strictly
  if (hostTrust.lockEntry.manifest_sha256 !== admission.lockEntry.manifest_sha256) {
    return failAdmission("manifest_changed");
  }
  // Verify srcDir strictly against the HOST TRUSTED.lock entry (blocks caller-smuggled extra trusted_trees!)
  const primaryRole: "base" | "head" = request.role === "head" ? "head" : "base";
  const alternateRole: "base" | "head" = primaryRole === "head" ? "base" : "head";
  let matchedRole: "base" | "head" | null = null;
  if (
    verifyWorkCopy(
      hostTrust.lockEntry as Parameters<typeof verifyWorkCopy>[0],
      admission.scenario,
      admission.srcDir,
      primaryRole,
    ).ok
  ) {
    matchedRole = primaryRole;
  } else if (
    verifyWorkCopy(
      hostTrust.lockEntry as Parameters<typeof verifyWorkCopy>[0],
      admission.scenario,
      admission.srcDir,
      alternateRole,
    ).ok
  ) {
    matchedRole = alternateRole;
  }
  if (matchedRole === null) {
    return failAdmission("tree_mismatch");
  }
  return {
    ...admission,
    lockEntry: hostTrust.lockEntry,
    matchedRole,
  };
}

const MAX_SNAPSHOT_COPY_FILE_BYTES = 64 * 1024 * 1024;

/**
 * R20-02 (A1 #2 / A2 #2 / C6-SBX-02, C1-CON-15, R44b①, D-6): copy a verified source tree into the
 * snapshot store strictly through pinned dirfd anchors. Source bytes are read via
 * `readBoundedRegularFileWithin` (held `O_DIRECTORY | O_NOFOLLOW` ancestor chain + `O_NOFOLLOW` leaf,
 * never a re-opened checked path) and destination bytes are written via `writeExclusivePinnedFileWithin`
 * (pinned ancestor chain + exclusive `O_NOFOLLOW` leaf + `fchmodSync` on the open FD). Destination
 * directories are created through `ensureSafeDirWithin`'s pinned chain, so a same-UID parent-directory
 * swap can never redirect a read or write outside the trusted boundaries.
 */
function copyDirNoSymlinks(srcRoot: string, srcDir: string, destRoot: string, destDir: string): boolean {
  try {
    ensureSafeDirWithin(destRoot, destDir, 0o700);
  } catch {
    return false;
  }
  let names: string[];
  try {
    names = fs.readdirSync(srcDir);
  } catch {
    return false;
  }
  for (const name of names) {
    if (name === ".git") continue;
    const srcPath = path.join(srcDir, name);
    const destPath = path.join(destDir, name);
    let st: ReturnType<typeof fs.lstatSync>;
    try {
      st = fs.lstatSync(srcPath);
    } catch {
      return false;
    }
    if (st.isSymbolicLink()) return false;
    if (st.isDirectory()) {
      if (!copyDirNoSymlinks(srcRoot, srcPath, destRoot, destPath)) return false;
    } else if (st.isFile()) {
      const read = readBoundedRegularFileWithin(srcRoot, srcPath, MAX_SNAPSHOT_COPY_FILE_BYTES);
      if (!read.ok) return false;
      const mode = (st.mode & 0o111) !== 0 ? 0o500 : 0o400;
      try {
        writeExclusivePinnedFileWithin(destRoot, destPath, read.bytes, mode);
      } catch {
        return false;
      }
    } else {
      return false;
    }
  }
  return true;
}

function createConfinedReadOnlySnapshot(
  snapshotsRoot: string,
  srcDir: string,
  lockEntry: TrustedLockEntry,
  scenario: string,
  role: "base" | "head",
  expectedTreeHash: string,
): { readonly ok: boolean; readonly dir?: string } {
  // R19-05 (A2 #6 / C6-SBX-02, C1-CON-15, R44b①): the FIRST full snapshot is materialized DIRECTLY inside
  // `<dataDir>/snapshots/<slot>/copy` from the verified `srcDir` (rejecting symlinks, skipping `.git`).
  // ZERO intermediate copies are created under TMPDIR or /tmp, so a hard exit cannot leave a copy of the
  // trusted tree outside the frozen storage boundary.
  const slotDir = path.join(snapshotsRoot, `cimedic-snap-${randomBytes(8).toString("hex")}`);
  const copyDir = path.join(slotDir, "copy");
  // R20-02 (A1 #2 / A2 #2): register the allocated slot for cleanup BEFORE writing any entry, so ANY
  // throw during copy/verify/freeze leaves ZERO half-written residue (never leak a partial snapshot).
  try {
    ensureSafeDirWithin(snapshotsRoot, slotDir, 0o700);
    if (!copyDirNoSymlinks(srcDir, srcDir, snapshotsRoot, copyDir)) {
      removeSnapshotDirSafely(snapshotsRoot, slotDir, true);
      return { ok: false };
    }
    const rechecked = verifyWorkCopy(
      lockEntry as Parameters<typeof verifyWorkCopy>[0],
      scenario,
      copyDir,
      role,
    );
    if (!rechecked.ok || !verifyStrictExecutionSnapshotSync(copyDir, [expectedTreeHash])) {
      removeSnapshotDirSafely(snapshotsRoot, slotDir, true);
      return { ok: false };
    }
    safeFreezeReadOnlyTreeWithin(snapshotsRoot, copyDir);
    return { ok: true, dir: copyDir };
  } catch {
    removeSnapshotDirSafely(snapshotsRoot, slotDir, true);
    return { ok: false };
  }
}

async function executeTrustedCommandWithHost(
  request: RunTrustedCommandRequest,
  hostConfig: TrustedCommandHostConfig,
): Promise<RunTrustedCommandResult> {
  // R12-02 / R13-03 (A2 #3, #4, #5): Strictly validate public request key allowlist, process identifiers
  // (outboxId/taskId/goalId/goalTaskIds/goalOutboxIds), and timeoutMs BEFORE ANY probe, lock read,
  // active-process check, snapshot creation, or launcher spawn!
  if (!hasOnlyAllowedTrustedRequestKeys(request)) {
    return failAdmission("invalid_request");
  }
  if (request.timeoutMs !== undefined && !isValidCommandTimeoutMs(request.timeoutMs)) {
    return failAdmission("invalid_request");
  }
  if (request.outboxId !== undefined && !isSafeProcessId(request.outboxId)) {
    return failAdmission("invalid_request");
  }
  if (request.custodyOutboxId !== undefined && !isSafeProcessId(request.custodyOutboxId)) {
    return failAdmission("invalid_request");
  }
  if (request.taskId !== undefined && !isSafeProcessId(request.taskId)) {
    return failAdmission("invalid_request");
  }
  if (request.goalId !== undefined && !isSafeProcessId(request.goalId)) {
    return failAdmission("invalid_request");
  }
  if (
    request.goalTaskIds !== undefined &&
    (!Array.isArray(request.goalTaskIds) || !request.goalTaskIds.every((id) => isSafeProcessId(id)))
  ) {
    return failAdmission("invalid_request");
  }
  if (
    request.goalOutboxIds !== undefined &&
    (!Array.isArray(request.goalOutboxIds) || !request.goalOutboxIds.every((id) => isSafeProcessId(id)))
  ) {
    return failAdmission("invalid_request");
  }
  if (
    request.goalStartedOutboxIds !== undefined &&
    (!Array.isArray(request.goalStartedOutboxIds) ||
      !request.goalStartedOutboxIds.every((id) => isSafeProcessId(id)))
  ) {
    return failAdmission("invalid_request");
  }
  const effectiveTimeoutMs = request.timeoutMs ?? DEFAULT_TRUSTED_TIMEOUT_MS;

  let admission = validateTrustedCommandAdmission(request);
  if (!admission.ok) {
    return admission;
  }

  // R13-03 / R14-01 (A1 C1, A2 #1 / C1-CON-15 / R44a②): UNCONDITIONALLY require authoritative host
  // repoRoot / fixturesRoot TRUSTED.lock binding across ALL public execution and review factories!
  // Missing trust root OR unregistered self-consistent caller bundles fail closed with 0 snapshots & 0 spawns.
  admission = verifyAdmissionAgainstHostTrustRoot(request, admission, hostConfig);
  if (!admission.ok) {
    return admission;
  }

  if (request.signal?.aborted) {
    return { ok: false, code: "aborted", reason: "before_release_aborted" };
  }

  // R11-02 / R12-02 (A1 Imp #3, A2 Imp #2 / Frozen D-10 §4): Probe Seatbelt ONCE authoritatively
  // BEFORE snapshot/launcher and pass preResolvedWriteConfinement into startLauncher (no double probe!).
  // When unavailable, fail closed ONLY if hostConfig.requireSeatbelt === true; otherwise emit structured
  // warning (defaulting to stderr if hostConfig.logger is omitted) and run with write_confinement="none".
  const requestedUseSeatbelt = hostConfig.useSeatbelt ?? true;
  let effectiveWriteConfinement: WriteConfinement = "none";
  let launchUseSeatbelt = false;
  if (requestedUseSeatbelt && process.platform === "darwin") {
    const confinement = (hostConfig.probeSeatbeltFn ?? probeSeatbelt)();
    if (confinement === "seatbelt") {
      effectiveWriteConfinement = "seatbelt";
      launchUseSeatbelt = true;
    } else if (hostConfig.requireSeatbelt === true) {
      return failAdmission("seatbelt_unavailable");
    } else {
      const warnFields = {
        scenario: admission.scenario,
        write_confinement: "none",
      };
      if (hostConfig.logger) {
        hostConfig.logger.warn("seatbelt_unavailable_fallback_none", warnFields);
      } else {
        emitDefaultSeatbeltFallbackWarn("seatbelt_unavailable_fallback_none", warnFields);
      }
      effectiveWriteConfinement = "none";
      launchUseSeatbelt = false;
    }
  }

  // R44b ① / C6-SBX-02a[j] / R10-03 (A1 #2) / R24-01: Verify zero active Task processes for this Goal
  // BEFORE creating any snapshot. An optional callback may only ADD evidence of activity; it never
  // replaces the local lifecycle + OS scan. Authoritative starts are unioned into that same scan.
  const includeSelfOutbox = request.includeSelfOutboxInActiveCheck === true || request.role === "head";
  if (hostConfig.checkGoalNoActiveProcesses) {
    const callbackClear = await raceAbort(request.signal, Promise.resolve(hostConfig.checkGoalNoActiveProcesses()));
    if (callbackClear === "aborted") {
      return { ok: false, code: "aborted", reason: "stopped_by_reclaim" };
    }
    if (!callbackClear) {
      return { ok: false, code: "retry", reason: "active_goal_process" };
    }
  }
  const authoritativeTaskIds: string[] = [];
  const authoritativeOutboxIds: string[] = [];
  const authoritativeStartedIds: string[] = [];
  if (request.goalId && (hostConfig.authoritativeTaskStarts || hostConfig.requireAuthoritativeTaskStarts)) {
    if (!hostConfig.authoritativeTaskStarts) {
      return { ok: false, code: "retry", reason: "active_goal_process" };
    }
    let read: Awaited<ReturnType<NonNullable<TrustedCommandHostConfig["authoritativeTaskStarts"]>>>;
    try {
      const readPromise = Promise.resolve(hostConfig.authoritativeTaskStarts(request.goalId));
      if (request.signal) {
        const signal = request.signal;
        read = await Promise.race([
          readPromise,
          new Promise<never>((_resolve, reject) => {
            if (signal.aborted) {
              reject(new Error("aborted"));
              return;
            }
            signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          }),
        ]);
      } else {
        read = await readPromise;
      }
    } catch {
      if (request.signal?.aborted) {
        return { ok: false, code: "aborted", reason: "before_release_aborted" };
      }
      return { ok: false, code: "retry", reason: "active_goal_process" };
    }
    const records = Array.isArray(read)
      ? read
      : "status" in read && read.status === "ok" && Array.isArray(read.starts)
        ? read.starts
        : null;
    if (!records) {
      return { ok: false, code: "retry", reason: "active_goal_process" };
    }
    for (const rec of records) {
      if (typeof rec.taskId === "string" && rec.taskId.length > 0) authoritativeTaskIds.push(rec.taskId);
      if (typeof rec.outboxId === "string" && rec.outboxId.length > 0) {
        authoritativeOutboxIds.push(rec.outboxId);
        if (rec.started) authoritativeStartedIds.push(rec.outboxId);
      }
    }
  }
  if (request.goalId && hostConfig.dataDir) {
    const mergedTaskIds = Array.from(new Set([
      ...(includeSelfOutbox && request.taskId
        ? [...(request.goalTaskIds ?? []), request.taskId]
        : (request.goalTaskIds ?? [])),
      ...authoritativeTaskIds,
    ]));
    const mergedOutboxIds = Array.from(new Set([
      ...(includeSelfOutbox && request.outboxId
        ? [...(request.goalOutboxIds ?? []), request.outboxId]
        : (request.goalOutboxIds ?? [])),
      ...authoritativeOutboxIds,
    ]));
    const mergedStartedIds = Array.from(new Set([
      ...(request.goalStartedOutboxIds ?? []),
      ...authoritativeStartedIds,
    ]));
    const noActive = await raceAbort(request.signal, Promise.resolve(checkGoalHasNoActiveProcesses({
      dataDir: hostConfig.dataDir,
      goalId: request.goalId,
      ...(!includeSelfOutbox && request.outboxId ? { excludeOutboxId: request.outboxId } : {}),
      ...(mergedTaskIds.length > 0 ? { taskIds: mergedTaskIds } : {}),
      ...(mergedOutboxIds.length > 0 ? { outboxIds: mergedOutboxIds } : {}),
      ...(mergedStartedIds.length > 0 ? { startedOutboxIds: mergedStartedIds } : {}),
      ...(hostConfig.processControl ? { processControl: hostConfig.processControl } : {}),
      ...(hostConfig.pythonBinary !== undefined ? { pythonBinary: hostConfig.pythonBinary } : {}),
    })));
    if (noActive === "aborted") {
      return { ok: false, code: "aborted", reason: "stopped_by_reclaim" };
    }
    if (!noActive) {
      return { ok: false, code: "retry", reason: "active_goal_process" };
    }
  } else if (request.goalId !== undefined && !hostConfig.checkGoalNoActiveProcesses) {
    // R13-03 (A1 C3 / R44b ①): Goal-scoped execution MUST fail closed when neither host dataDir
    // nor checkGoalNoActiveProcesses is bound (NEVER skip clean-slate verification!).
    return failAdmission("clean_slate_unverifiable");
  }

  const runToken = randomBytes(6).toString("hex");
  const ownsTempDataDir = !hostConfig.dataDir;
  const effectiveDataDir = hostConfig.dataDir
    ? ensureSafeDirWithin(hostConfig.dataDir, hostConfig.dataDir, 0o700)
    : fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cimedic-trusted-data-")));
  const snapshotsRoot = ensureSafeDirWithin(effectiveDataDir, path.join(effectiveDataDir, "snapshots"), 0o700);

  if (request.signal?.aborted) {
    return { ok: false, code: "aborted", reason: "stopped_by_reclaim" };
  }
  let snapshotDir: string | null = null;
  let tempRunDir: string | null = null;
  let cleanupConfirmed = false;
  let postRunVerifyFailed = false;
  try {
    const snap = createConfinedReadOnlySnapshot(
      snapshotsRoot,
      admission.srcDir,
      admission.lockEntry,
      admission.scenario,
      admission.matchedRole,
      admission.verifiedTreeHash,
    );
    if (snap.dir) {
      snapshotDir = snap.dir;
    }
    if (!snap.ok || !snapshotDir) {
      cleanupConfirmed = true;
      return failAdmission("tree_mismatch");
    }

    const goalId = request.goalId ?? `precheck_${runToken}`;
    const taskId = request.taskId ?? `trusted_${runToken}`;
    const domainOutboxId = request.outboxId ?? `trusted_${runToken}`;
    const custodyOutboxId = request.custodyOutboxId ?? domainOutboxId;
    const lifecycleRole: "review" | "precheck" = request.lifecycleRole ?? (request.goalId ? "review" : "precheck");
    const custodyLifecyclePhase: "base" | "head" | undefined =
      lifecycleRole === "review" ? (request.role === "head" ? "head" : "base") : undefined;
    const metaDir = request.custodyMetaDir
      ? ensureSafeDirWithin(effectiveDataDir, request.custodyMetaDir, 0o700)
      : request.metaDir
        ? ensureSafeDirWithin(effectiveDataDir, request.metaDir, 0o700)
        : ensureSafeDirWithin(effectiveDataDir, path.join(effectiveDataDir, "reviews", taskId, ".cimedic", custodyOutboxId), 0o700);
    tempRunDir = ensureSafeDirWithin(
      effectiveDataDir,
      path.join(effectiveDataDir, "reviews", taskId, "tmp", `${custodyOutboxId}-${runToken}`),
      0o700,
    );

    const stdoutChunks: Uint8Array[] = [];
    const stderrChunks: Uint8Array[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let captureGapOccurred = false;
    const captureCap = resolveCaptureCap(hostConfig.maxCapturedStreamBytes);
    const knownSecrets = hostConfig.knownSecrets ?? [];
    const REDACTED_TAIL_WINDOW = OUTPUT_TAIL_BYTES * 2;
    // R12-05 / R17-06 (A1 C6, A1 Imp #2, A2 #7 / C1-RED-01/03/04): Maintain independent stdout and
    // stderr streaming redactors + PEM shields ALONGSIDE combined chronological arrival-order redaction
    // so secrets split across stdout chunks while stderr arrives in between AND cross-stream secrets
    // are BOTH redacted! Once any capture cap / truncation gap occurs, fail closed by withholding all
    // post-gap bytes and undecided trailing carry bytes.
    const dualTailRedactor = createDualStreamTailRedactor(knownSecrets, REDACTED_TAIL_WINDOW);

    const feedArrivalTail = (stream: "stdout" | "stderr", slice: Uint8Array, truncatedHere: boolean): void => {
      if (captureGapOccurred) return;
      if (slice.byteLength > 0) {
        dualTailRedactor.push(stream, slice);
      }
      if (truncatedHere) {
        captureGapOccurred = true;
      }
    };

    const cmdExe = admission.argv[0] ?? "";
    const cmdArgs = admission.argv.slice(1);

    // R24-03: a prior attempt already released this command and lost the exit audit. Do not release again.
    if (effectiveDataDir && readLifecycleAuditMissing(effectiveDataDir, domainOutboxId)) {
      cleanupConfirmed = true;
      return { ok: false, code: "retry", reason: "group_unconfirmed" };
    }
    if (request.signal?.aborted) {
      return { ok: false, code: "aborted", reason: "stopped_by_reclaim" };
    }

    const session = await startLauncher({
      dataDir: effectiveDataDir,
      metaDir,
      treeDir: snapshotDir,
      tempDir: tempRunDir,
      goalId,
      taskId,
      outboxId: custodyOutboxId,
      ...(custodyOutboxId !== domainOutboxId ? { lifecycleOutboxId: domainOutboxId } : {}),
      role: lifecycleRole,
      command: cmdExe,
      args: cmdArgs,
      ...(request.env ? { env: request.env } : {}),
      workerTimeoutMs: effectiveTimeoutMs,
      useSeatbelt: launchUseSeatbelt,
      preResolvedWriteConfinement: effectiveWriteConfinement,
      ...(hostConfig.requireSeatbelt !== undefined ? { requireSeatbelt: hostConfig.requireSeatbelt } : {}),
      ...(hostConfig.logger ? { logger: hostConfig.logger } : {}),
      readOnlyTree: true,
      ...(hostConfig.knownSecrets ? { knownSecrets: hostConfig.knownSecrets } : {}),
      ...(hostConfig.pythonBinary ? { pythonBinary: hostConfig.pythonBinary } : {}),
      trustedVerify: {
        cwd: snapshotDir,
        expectedTrees: [admission.verifiedTreeHash],
        lockEntry: admission.lockEntry,
        scenarioId: admission.scenario,
        role: admission.matchedRole,
        scratchDir: tempRunDir,
      },
      onOutput: (chunk) => {
        if (chunk.stream === "stdout") {
          if (stdoutBytes >= captureCap) {
            if (chunk.chunk.byteLength > 0) {
              captureGapOccurred = true;
            }
            return;
          }
          const remaining = captureCap - stdoutBytes;
          const overflow = chunk.chunk.byteLength > remaining;
          const slice = chunk.chunk.subarray(0, remaining);
          const buf = Buffer.from(slice);
          stdoutChunks.push(buf);
          stdoutBytes += buf.byteLength;
          feedArrivalTail("stdout", buf, overflow);
        } else {
          if (stderrBytes >= captureCap) {
            if (chunk.chunk.byteLength > 0) {
              captureGapOccurred = true;
            }
            return;
          }
          const remaining = captureCap - stderrBytes;
          const overflow = chunk.chunk.byteLength > remaining;
          const slice = chunk.chunk.subarray(0, remaining);
          const buf = Buffer.from(slice);
          stderrChunks.push(buf);
          stderrBytes += buf.byteLength;
          feedArrivalTail("stderr", buf, overflow);
        }
      },
    });

    const pc =
      hostConfig.processControl ??
      createProcessControl(hostConfig.pythonBinary !== undefined ? { pythonBinary: hostConfig.pythonBinary } : undefined);
    const runtime = createFsExecutionRuntime(effectiveDataDir, undefined, {
      warn: (event, fields) => hostConfig.logger?.warn(event, fields),
    });
    let released = false;
    let reclaimDoneSettled = false;
    let resolveReclaimDone: ((res: { readonly confirmedGone: boolean }) => void) | null = null;
    const reclaimDonePromise = new Promise<{ readonly confirmedGone: boolean }>((resolve) => {
      resolveReclaimDone = resolve;
    });
    function settleReclaimDone(confirmedGone: boolean): void {
      if (reclaimDoneSettled) return;
      reclaimDoneSettled = true;
      resolveReclaimDone?.({ confirmedGone });
    }

    async function reclaimViaPersistedIdentity(
      hasLauncherOnly: boolean,
      deadlineMonoMs?: number,
    ): Promise<{ readonly confirmedGone: boolean }> {
      try {
        session.closeParentPipe();
      } catch {
        // ignore close race
      }
      const launcherState = runtime.readLauncherRecordState
        ? runtime.readLauncherRecordState(metaDir)
        : ({ status: "missing" as const });
      const readReviewOrWorkerPid = () =>
        lifecycleRole === "review"
          ? runtime.readReviewPidState
            ? runtime.readReviewPidState(metaDir)
            : (() => {
                const rec = runtime.readReviewPid?.(metaDir) ?? null;
                return rec ? ({ status: "ok" as const, record: rec }) : ({ status: "missing" as const });
              })()
          : runtime.readWorkerPidState
            ? runtime.readWorkerPidState(metaDir)
            : (() => {
                const rec = runtime.readWorkerPid(metaDir);
                return rec ? ({ status: "ok" as const, record: rec }) : ({ status: "missing" as const });
              })();
      const pidState = readReviewOrWorkerPid();
      const effectiveDeadlineMono = deadlineMonoMs ?? (hostMonotonicMs() + 900);
      const requireCustodyLedger =
        !hasLauncherOnly &&
        ((pidState.status === "ok" && pidState.record.custody_armed === true) ||
          (released && (session.pgidB() ?? 0) > 1));
      const expectedRootPid =
        (pidState.status === "ok" ? pidState.record.leader_pid : undefined) ?? session.pgidB() ?? undefined;
      const stopRes = await stopAndConfirmGroupB({
        processControl: pc,
        outboxId: custodyOutboxId,
        pidRecord: pidState.status === "ok" ? pidState.record : null,
        pidRecordCorrupt: pidState.status === "corrupt",
        launcherRecord: launcherState.status === "ok" ? launcherState.record : null,
        launcherRecordCorrupt: launcherState.status === "corrupt",
        rereadPidRecord: readReviewOrWorkerPid,
        ...(runtime.readTrackedDescendants
          ? {
              readTrackedDescendants: () =>
                runtime.readTrackedDescendants!(metaDir, {
                  outboxId: custodyOutboxId,
                  custodyHmacKey: session.custodyHmacKey,
                  ...(expectedRootPid !== undefined ? { expectedRootPid } : {}),
                  requireLedger: requireCustodyLedger,
                  requireDrained: requireCustodyLedger,
                }),
            }
          : {}),
        hasLauncherOnly: hasLauncherOnly && pidState.status === "missing",
        graceMs: 0,
        directSigkill: true,
        ...(requireCustodyLedger ? { allowGracefulLauncherDrainMs: 380 } : {}),
        deadlineMonoMs: effectiveDeadlineMono,
        singleScanTimeoutMs: 400,
        onSignalSent: (signal, pgid, meta) =>
          runtime.recordSignalLifecycle?.({
            role: lifecycleRole,
            goalId,
            taskId,
            outboxId: domainOutboxId,
            pgid,
            signal,
            ...(custodyLifecyclePhase !== undefined ? { phase: custodyLifecyclePhase } : {}),
            ...(meta ? { monotonicMs: meta.monotonicMs, wallTs: meta.wallTs } : {}),
          }),
        persistSignalAuditDebt: (entries) => {
          for (const e of entries) {
            runtime.recordSignalLifecycleDebt?.({
              role: lifecycleRole,
              goalId,
              taskId,
              outboxId: domainOutboxId,
              pgid: e.pgid,
              signal: e.signal,
              ...(custodyLifecyclePhase !== undefined ? { phase: custodyLifecyclePhase } : {}),
              monotonicMs: e.meta.monotonicMs,
              wallTs: e.meta.wallTs,
            });
          }
        },
      });
      await Promise.race([
        session.wait().then(() => undefined),
        new Promise<void>((r) => setTimeout(r, 80)),
      ]);
      return { confirmedGone: stopRes.confirmedGone };
    }

    async function confirmOutboxDescendantsGone(deadlineMonoMs?: number): Promise<boolean> {
      const effectiveDeadlineMono = deadlineMonoMs ?? (hostMonotonicMs() + 700);
      const totalBudget = Math.max(100, effectiveDeadlineMono - hostMonotonicMs());
      try {
        session.closeParentPipe();
      } catch {
        // ignore close race
      }
      const exitWaitCap = totalBudget > 1000 ? 600 : 200;
      const exitWaitMs = Math.max(0, Math.min(exitWaitCap, effectiveDeadlineMono - hostMonotonicMs()));
      if (exitWaitMs > 0) {
        await Promise.race([
          session.waitLauncherExit(),
          new Promise<void>((r) => setTimeout(r, exitWaitMs)),
        ]);
      }
      const groupACap = totalBudget > 1000 ? 600 : 250;
      const groupADeadline = Math.min(effectiveDeadlineMono, hostMonotonicMs() + groupACap);
      while (isGroupAliveKernel(session.launcherPid) && hostMonotonicMs() < groupADeadline) {
        await new Promise<void>((r) => setTimeout(r, 15));
      }
      if (isGroupAliveKernel(session.launcherPid)) {
        return false;
      }
      // R12-01 / R13-01 (A1 C1, C2; A2 #1, #2): Verify supervisor-HMAC-authenticated descendants ledger
      // (catches detached { env: {} } children AND fails closed on tampering, deletion, or missing drained footer!)
      if (runtime.readTrackedDescendants) {
        const expectedRootPid = session.pgidB() ?? undefined;
        const requireCustodyLedger = released && (expectedRootPid ?? 0) > 1;
        const snap = runtime.readTrackedDescendants(metaDir, {
          outboxId: custodyOutboxId,
          custodyHmacKey: session.custodyHmacKey,
          ...(expectedRootPid !== undefined ? { expectedRootPid } : {}),
          requireLedger: requireCustodyLedger,
          requireDrained: requireCustodyLedger,
        });
        if (snap.corrupt || snap.trackErr || snap.unauthenticated || snap.missing) {
          return false;
        }
        for (const entry of snap.entries) {
          if (hostMonotonicMs() >= effectiveDeadlineMono) return false;
          if (!pc.isPidAlive || !pc.readProcStartTime || !pc.signalPid) continue;
          const alive = await pc.isPidAlive(entry.pid).catch(() => true);
          if (!alive) continue;
          if (!isSubsecondStartTime(entry.start_time)) return false;
          const probeBudget = Math.max(1, Math.min(400, effectiveDeadlineMono - hostMonotonicMs()));
          const liveStart = await pc.readProcStartTime(entry.pid, { timeoutMs: probeBudget }).catch(() => null);
          if (liveStart === null) {
            if (!(await pc.isPidAlive(entry.pid).catch(() => true))) continue;
            return false;
          }
          if (!isSubsecondStartTime(liveStart)) return false;
          if (liveStart !== entry.start_time) continue;
          try {
            await pc.signalPid(entry.pid, "SIGKILL");
            void runtime.recordSignalLifecycle?.({
              role: lifecycleRole,
              goalId,
              taskId,
              outboxId: domainOutboxId,
              pgid: entry.pgid ?? entry.pid,
              signal: "SIGKILL",
              ...(custodyLifecyclePhase !== undefined ? { phase: custodyLifecyclePhase } : {}),
              monotonicMs: hostMonotonicMs(),
              wallTs: new Date().toISOString(),
            });
          } catch {
            return false;
          }
          while ((await pc.isPidAlive(entry.pid).catch(() => true)) && hostMonotonicMs() < effectiveDeadlineMono) {
            await new Promise<void>((r) => setTimeout(r, 15));
          }
          if (await pc.isPidAlive(entry.pid).catch(() => true)) {
            return false;
          }
        }
      }
      const scanCap = totalBudget > 1000 ? 1500 : 450;
      const maxUnreadableRetries = totalBudget > 1000 ? 3 : 1;
      try {
        const firstScanBudget = Math.min(scanCap, effectiveDeadlineMono - hostMonotonicMs());
        if (firstScanBudget <= 0) return false;
        let scanned = await pc.scanByOutbox(custodyOutboxId, {
          timeoutMs: firstScanBudget,
        });
        for (let attempt = 0; attempt < maxUnreadableRetries; attempt += 1) {
          if (scanned.length === 0 || scanned.some((p) => p.hasEnvMarker || p.envReadable)) break;
          const retryDelay = Math.min(60, Math.max(0, effectiveDeadlineMono - hostMonotonicMs() - 100));
          if (retryDelay <= 0) break;
          await new Promise<void>((r) => setTimeout(r, retryDelay));
          const retryScanBudget = Math.min(scanCap, effectiveDeadlineMono - hostMonotonicMs());
          if (retryScanBudget <= 0) return false;
          scanned = await pc.scanByOutbox(custodyOutboxId, {
            timeoutMs: retryScanBudget,
          });
        }
        return scanned.length === 0;
      } catch {
        return false;
      }
    }

    let stopEscalationStarted = false;
    let sharedStopDeadlineMonoMs: number | null = null;
    function armBoundedReclaimAfterStop(graceMs: number, pipeSent: boolean, callerDeadlineMonoMs?: number): void {
      if (stopEscalationStarted) return;
      stopEscalationStarted = true;
      const reclaimDeadlineMonoMs =
        sharedStopDeadlineMonoMs ??
        callerDeadlineMonoMs ??
        (hostMonotonicMs() + (graceMs <= 0 ? 850 : graceMs + 900));
      sharedStopDeadlineMonoMs = reclaimDeadlineMonoMs;
      // R10-02 / R11-05 (A1 #4 / A2 #2): On direct-kill (graceMs <= 0), check clean pipe exit for max 20ms,
      // and EVEN on fast exit confirm zero escaped CIMEDIC_OUTBOX_ID / custody descendants before settling confirmedGone!
      const waitBudgetMs = pipeSent ? (graceMs <= 0 ? 20 : graceMs + 150) : 0;
      void (async () => {
        if (waitBudgetMs > 0) {
          const clampedWait = Math.max(0, Math.min(waitBudgetMs, reclaimDeadlineMonoMs - hostMonotonicMs()));
          const waitOutcome =
            clampedWait > 0
              ? await Promise.race([
                  session.wait().then((info) => ({ done: true as const, info })),
                  new Promise<{ done: false }>((r) => setTimeout(() => r({ done: false }), clampedWait)),
                ])
              : ({ done: false } as const);
          if (
            waitOutcome.done &&
            waitOutcome.info.groupEmptyConfirmed === true &&
            !waitOutcome.info.launcherExitedAbnormally
          ) {
            const descendantsGone = await confirmOutboxDescendantsGone(reclaimDeadlineMonoMs);
            if (descendantsGone) {
              settleReclaimDone(true);
              return;
            }
            settleReclaimDone(false);
            return;
          }
        }
        const reclaimed = await reclaimViaPersistedIdentity(!released, reclaimDeadlineMonoMs);
        settleReclaimDone(reclaimed.confirmedGone);
      })().catch(() => {
        settleReclaimDone(false);
      });
    }

    async function stopWithBoundedReclaim(graceMs: number, callerDeadlineMonoMs?: number): Promise<boolean> {
      const effectiveDeadline =
        sharedStopDeadlineMonoMs ??
        callerDeadlineMonoMs ??
        (hostMonotonicMs() + (graceMs <= 0 ? 850 : graceMs + 900));
      sharedStopDeadlineMonoMs = effectiveDeadline;
      let sent = false;
      try {
        sent = !released ? await session.abort() : await session.stop(graceMs, effectiveDeadline);
      } catch {
        sent = false;
      }
      armBoundedReclaimAfterStop(graceMs, sent, effectiveDeadline);
      return sent;
    }

    let abortedBySignal = false;
    let resolveSignalAbort: (() => void) | null = null;
    const signalAbort = new Promise<void>((resolve) => {
      resolveSignalAbort = resolve;
    });
    const onSignalAbort = (): void => {
      abortedBySignal = true;
      resolveSignalAbort?.();
      void stopWithBoundedReclaim(0);
    };
    if (request.signal) {
      if (request.signal.aborted) onSignalAbort();
      else request.signal.addEventListener("abort", onSignalAbort, { once: true });
    }

    try {
      await hostConfig.onSnapshotReady?.(snapshotDir);
      const preTask = Promise.resolve(
        request.beforeRelease?.({
          snapshotDir,
          pgid: session.launcherPid,
          stop: (graceMs, deadlineMonoMs) => stopWithBoundedReclaim(graceMs, deadlineMonoMs),
        }),
      ).then((pre) => ({ kind: "pre" as const, pre }));
      const preOutcome = request.signal
        ? await Promise.race([
            preTask,
            signalAbort.then(() => ({ kind: "aborted" as const, pre: undefined })),
          ])
        : await preTask;
      const pre = preOutcome.pre;
      if (preOutcome.kind === "aborted" || (pre && pre.abort) || request.signal?.aborted) {
        // R9-01 (A1 #1): Pre-release abort MUST use abort() and confirm Group A reaches kernel ESRCH!
        let abortSent = false;
        try {
          abortSent = await session.abort();
        } catch {
          abortSent = false;
        }
        const waitOutcome = await Promise.race([
          session.wait().then((info) => ({ done: true as const, info })),
          new Promise<{ done: false }>((r) => setTimeout(() => r({ done: false }), abortSent ? 350 : 50)),
        ]);
        const cleanGone =
          waitOutcome.done &&
          waitOutcome.info.groupEmptyConfirmed === true &&
          !waitOutcome.info.launcherExitedAbnormally &&
          !isGroupAliveKernel(session.launcherPid);
        if (!cleanGone) {
          const reclaimed = await reclaimViaPersistedIdentity(true);
          if (!reclaimed.confirmedGone) {
            return { ok: false, code: "retry", reason: "group_unconfirmed" };
          }
        }
        cleanupConfirmed = true;
        return { ok: false, code: "aborted", reason: "before_release_aborted" };
      }

      let startedPgid = session.launcherPid;
      released = true;
      let exit: Awaited<ReturnType<typeof session.wait>> | null = null;
      try {
        const started = await session.release();
        startedPgid = started.pgid;
      } catch (releaseErr) {
        const waitRes = await Promise.race([
          session.wait(),
          new Promise<null>((r) => setTimeout(() => r(null), 1500)),
        ]);
        const refused =
          (releaseErr as { refusedReason?: string }).refusedReason ?? waitRes?.refusedReason;
        if (refused === "host_release_state_persist_failed") {
          released = false;
          if (waitRes?.groupEmptyConfirmed === true && !waitRes.launcherExitedAbnormally && !isGroupAliveKernel(session.launcherPid)) {
            cleanupConfirmed = true;
          } else {
            const reclaimed = await reclaimViaPersistedIdentity(true);
            if (reclaimed.confirmedGone) {
              cleanupConfirmed = true;
            }
          }
          return { ok: false, code: "retry", reason: "group_unconfirmed" };
        }
        if (refused === "snapshot_mismatch") {
          // R28-04: pre-run mismatch shares the post-run cleanup gate — persist pending_terminal
          // and return retry while cleanup is unconfirmed.
          if (effectiveDataDir && domainOutboxId) {
            try {
              writeReviewPendingTerminal(effectiveDataDir, domainOutboxId);
            } catch {
              return { ok: false, code: "retry", reason: "group_unconfirmed" };
            }
          }
          if (waitRes?.groupEmptyConfirmed === true && !waitRes.launcherExitedAbnormally && !isGroupAliveKernel(session.launcherPid)) {
            cleanupConfirmed = true;
          } else {
            const reclaimed = await reclaimViaPersistedIdentity(true);
            if (reclaimed.confirmedGone) cleanupConfirmed = true;
          }
          if (!cleanupConfirmed) {
            return { ok: false, code: "retry", reason: "group_unconfirmed" };
          }
          return {
            ok: false,
            code: "sandbox_unavailable",
            reason: "snapshot_mismatch",
            phase: "pre_exec",
          };
        }
        if (!waitRes || !waitRes.groupEmptyConfirmed || waitRes.launcherExitedAbnormally) {
          const reclaimed = await reclaimViaPersistedIdentity(false);
          if (!reclaimed.confirmedGone) {
            return { ok: false, code: "retry", reason: "group_unconfirmed" };
          }
          cleanupConfirmed = true;
          if (stopEscalationStarted) {
            return { ok: false, code: "aborted", reason: "stopped_by_reclaim" };
          }
          return { ok: false, code: "retry", reason: "group_unconfirmed" };
        }
        // R9-04 (A1 #4 / A2 #5): NEVER bypass post-exit snapshot re-verification when release() timed out/rejected
        // but the command still ran and exited! Funnel directly into unified group-empty + post-exit verify below!
        exit = waitRes;
        startedPgid = session.pgidB() ?? startedPgid;
      }

      if (exit === null) {
        if (request.afterStarted) {
          const afterStartedPromise = Promise.resolve(
            request.afterStarted({
              snapshotDir,
              pgid: startedPgid,
              stop: (graceMs, deadlineMonoMs) => stopWithBoundedReclaim(graceMs, deadlineMonoMs),
            }),
          );
          // R9-01 (A1 #1 / A2 #1): Never hang indefinitely on hung review.started commit while stop/reclaim completes!
          const afterOutcome = await Promise.race([
            afterStartedPromise.then(() => ({ kind: "done" as const })),
            reclaimDonePromise.then((rec) => ({ kind: "reclaimed" as const, confirmedGone: rec.confirmedGone })),
          ]);
          if (afterOutcome.kind === "reclaimed") {
            void afterStartedPromise.catch(() => {});
            if (!afterOutcome.confirmedGone) {
              return { ok: false, code: "retry", reason: "group_unconfirmed" };
            }
            cleanupConfirmed = true;
            return { ok: false, code: "aborted", reason: "stopped_by_reclaim" };
          }
        }

        const waitRace = await Promise.race([
          session.wait().then((e) => ({ kind: "exit" as const, exit: e })),
          reclaimDonePromise.then((rec) => ({ kind: "reclaimed" as const, confirmedGone: rec.confirmedGone })),
        ]);
        if (waitRace.kind === "reclaimed") {
          if (!waitRace.confirmedGone) {
            return { ok: false, code: "retry", reason: "group_unconfirmed" };
          }
          cleanupConfirmed = true;
          return { ok: false, code: "aborted", reason: "stopped_by_reclaim" };
        }
        exit = waitRace.exit;
      }

      if (exit.refusedReason === "snapshot_mismatch") {
        if (effectiveDataDir && domainOutboxId) {
          try {
            writeReviewPendingTerminal(effectiveDataDir, domainOutboxId);
          } catch {
            return { ok: false, code: "retry", reason: "group_unconfirmed" };
          }
        }
        if (exit.groupEmptyConfirmed === true && !exit.launcherExitedAbnormally) {
          cleanupConfirmed = true;
        } else {
          const reclaimed = await reclaimViaPersistedIdentity(false);
          if (reclaimed.confirmedGone) cleanupConfirmed = true;
        }
        if (!cleanupConfirmed) {
          return { ok: false, code: "retry", reason: "group_unconfirmed" };
        }
        return {
          ok: false,
          code: "sandbox_unavailable",
          reason: "snapshot_mismatch",
          phase: "pre_exec",
        };
      }
      if (!exit.groupEmptyConfirmed || exit.launcherExitedAbnormally) {
        const reclaimed = await reclaimViaPersistedIdentity(false);
        if (!reclaimed.confirmedGone) {
          return { ok: false, code: "retry", reason: "group_unconfirmed" };
        }
        cleanupConfirmed = true;
        if (stopEscalationStarted || abortedBySignal) {
          return { ok: false, code: "aborted", reason: "stopped_by_reclaim" };
        }
        return { ok: false, code: "retry", reason: "group_unconfirmed" };
      }
      if (abortedBySignal || stopEscalationStarted) {
        const descendantsGone = await confirmOutboxDescendantsGone(hostMonotonicMs() + 700);
        if (!descendantsGone) {
          return { ok: false, code: "retry", reason: "group_unconfirmed" };
        }
        cleanupConfirmed = true;
        return { ok: false, code: "aborted", reason: "stopped_by_reclaim" };
      }

      // R11-05 / R12-01 (A1 C1, A2 #2): Confirm Group A, Group B, kernel-tracked descendants, AND same-UID
      // CIMEDIC_OUTBOX_ID escaped descendants are ALL gone on BOTH Stage 2a (base) and Stage 2b (head) exit paths!
      const descendantsGone = await confirmOutboxDescendantsGone(hostMonotonicMs() + 2500);

      // R44b ② / C6-SBX-02a[i] / R12-04 (A1 C5): Re-verify the snapshot. A known mismatch is the
      // refusal even when descendant confirmation is still noisy; it must not be reported as
      // group_unconfirmed and retried into a later pass.
      const postWorkCopy = verifyWorkCopy(
        admission.lockEntry as Parameters<typeof verifyWorkCopy>[0],
        admission.scenario,
        snapshotDir,
        admission.matchedRole,
      );
      const postStrictMatch =
        postWorkCopy.ok &&
        verifyStrictExecutionSnapshotSync(snapshotDir, [admission.verifiedTreeHash]);
      if (!postWorkCopy.ok || !postStrictMatch) {
        postRunVerifyFailed = true;
        try {
          appendLifecycleEvent(
            effectiveDataDir,
            {
              kind: "refused",
              role: lifecycleRole,
              goal_id: goalId,
              task_id: taskId,
              outbox_id: domainOutboxId,
              pgid: startedPgid,
              reason: "snapshot_mismatch",
              source: "supervisor",
              monotonic_ms: hostMonotonicMs(),
              wall_ts: new Date().toISOString(),
              ...(custodyLifecyclePhase !== undefined ? { phase: custodyLifecyclePhase } : {}),
            },
            hostConfig.knownSecrets !== undefined
              ? { knownSecrets: hostConfig.knownSecrets }
              : undefined,
          );
        } catch {
          // Best-effort lifecycle audit; still discard untrusted result
        }
        if (effectiveDataDir && domainOutboxId) {
          try {
            writeReviewPendingTerminal(effectiveDataDir, domainOutboxId);
          } catch {
            // R28-04: marker write failure fails closed — never treat as a terminal mismatch.
            return { ok: false, code: "retry", reason: "group_unconfirmed" };
          }
        }
        if (!descendantsGone) {
          return { ok: false, code: "retry", reason: "group_unconfirmed" };
        }
        return {
          ok: false,
          code: "sandbox_unavailable",
          reason: "snapshot_mismatch",
          phase: "post_run",
        };
      }
      if (!descendantsGone) {
        return { ok: false, code: "retry", reason: "group_unconfirmed" };
      }
      cleanupConfirmed = true;

      const outText = Buffer.concat(stdoutChunks).toString("utf8");
      const errText = Buffer.concat(stderrChunks).toString("utf8");
      // R12-05 / R17-06 (A1 C6, A1 Imp #2, A2 #7 / C1-RED-01/03/04): Finalize the dual-timeline
      // redactor ONLY when zero capture cap or launcher truncation gap occurred; otherwise fail closed
      // by discarding undecided trailing carry bytes!
      // R24-03: never adopt a successful command (review.passed upstream) when the exit audit was lost.
      if (exit.lifecycleFlushIncomplete === true) {
        if (effectiveDataDir) {
          try {
            markLifecycleAuditMissing(effectiveDataDir, domainOutboxId);
          } catch {
            // Retry is fail-closed even when the marker write fails.
          }
        }
        return { ok: false, code: "retry", reason: "group_unconfirmed" };
      }

      const launcherTruncated = exit.outputTruncated === true;
      const outputTruncated = captureGapOccurred || launcherTruncated;
      const finalizedRedacted = dualTailRedactor.finish({
        truncated: outputTruncated,
      });
      const tail = tailUtf8Bytes(finalizedRedacted, OUTPUT_TAIL_BYTES);
      return {
        ok: true,
        exit_code: exit.exitCode ?? 1,
        signal: exit.signal,
        stdout: outText,
        stderr: errText,
        output_tail: tail,
        ...(exit.wallclockTimedOut ? { timedOut: true } : {}),
        groupEmpty: true,
        tree_hash: admission.verifiedTreeHash,
        snapshot_dir: snapshotDir,
        write_confinement: effectiveWriteConfinement,
        ...(outputTruncated ? { output_truncated: true } : {}),
      };
    } finally {
      if (request.signal) {
        request.signal.removeEventListener("abort", onSignalAbort);
      }
      try {
        session.closeParentPipe();
      } catch {
        // ignore close race
      }
      // R13-02 (A2 #5): Bound `finally` waitLauncherExit + Group A kernel ESRCH wait strictly by the
      // shared stop monotonic deadline (ZERO extra serial +1000ms/+400ms overrun after stop/reclaim!).
      const finallyDeadlineMono = sharedStopDeadlineMonoMs ?? (hostMonotonicMs() + 600);
      const waitExitBudget = Math.max(0, finallyDeadlineMono - hostMonotonicMs());
      if (waitExitBudget > 0) {
        await Promise.race([
          session.waitLauncherExit(),
          new Promise<void>((r) => setTimeout(r, waitExitBudget)),
        ]);
      }
      // Ensure Stage 2a Group A reaches kernel ESRCH before returning so Stage 2b's pre-snapshot
      // self-outbox scan never trips on our own just-exiting launcher under heavy CPU concurrency.
      while (isGroupAliveKernel(session.launcherPid) && hostMonotonicMs() < finallyDeadlineMono) {
        const w = Math.min(15, finallyDeadlineMono - hostMonotonicMs());
        if (w <= 0) break;
        await new Promise<void>((r) => setTimeout(r, w));
      }
    }
  } finally {
    if (snapshotDir) {
      // R12-03 (A1 C4, A2 #3): Use pinned dirfd + fchmodSync cleanup (NEVER path-based chmodSync,
      // NEVER chmod hardlinks nlink > 1) and SKIP chmod when post-run snapshot verification failed!
      removeSnapshotDirSafely(effectiveDataDir, snapshotDir, !postRunVerifyFailed);
    }
    if (tempRunDir) {
      try {
        safeChmodAndRemoveTreeWithin(effectiveDataDir, tempRunDir, { allowChmod: true });
      } catch {
        // ignore cleanup race
      }
    }
    // R12-01 / R12-03 (A1 C1, C4; A2 #2, #3): NEVER delete temporary effectiveDataDir / recovery records
    // when cleanup is unconfirmed, and clean via pinned dirfd tree removal (skip chmod on postRunVerifyFailed).
    if (ownsTempDataDir && cleanupConfirmed) {
      try {
        safeChmodAndRemoveTreeWithin(path.dirname(effectiveDataDir), effectiveDataDir, {
          allowChmod: !postRunVerifyFailed,
        });
      } catch {
        // ignore cleanup race
      }
    }
  }
}

export function createTrustedCommandRunner(hostConfig: TrustedCommandHostConfig): {
  runTrustedCommand(request: RunTrustedCommandRequest): Promise<RunTrustedCommandResult>;
} {
  return {
    runTrustedCommand(request: RunTrustedCommandRequest): Promise<RunTrustedCommandResult> {
      return executeTrustedCommandWithHost(request, hostConfig);
    },
  };
}

export async function runTrustedCommand(
  request: RunTrustedCommandRequest,
): Promise<RunTrustedCommandResult> {
  // R13-03 (A1 C3): Default public runTrustedCommand MUST verify against host <cwd>/fixtures/TRUSTED.lock
  // via C1 resolveTrustedTarget (never trust caller-forged self-consistent lockEntry/manifestBytes!).
  const procCwd = (process as unknown as { cwd?: () => string }).cwd;
  const hostRepoRoot = typeof procCwd === "function" ? procCwd() : "";
  return executeTrustedCommandWithHost(request, { repoRoot: hostRepoRoot });
}

export function createSandboxCommandRunner(hostConfig: SandboxCommandRunnerConfig): {
  runCommandInSandbox(request: RunCommandInSandboxRequest): Promise<RunCommandInSandboxResult>;
} {
  const trustedRunner = createTrustedCommandRunner({
    repoRoot: hostConfig.repoRoot,
    ...(hostConfig.dataDir !== undefined ? { dataDir: hostConfig.dataDir } : {}),
    ...(hostConfig.knownSecrets !== undefined ? { knownSecrets: hostConfig.knownSecrets } : {}),
    ...(hostConfig.useSeatbelt !== undefined ? { useSeatbelt: hostConfig.useSeatbelt } : {}),
    ...(hostConfig.requireSeatbelt !== undefined ? { requireSeatbelt: hostConfig.requireSeatbelt } : {}),
    ...(hostConfig.probeSeatbeltFn !== undefined ? { probeSeatbeltFn: hostConfig.probeSeatbeltFn } : {}),
    ...(hostConfig.logger !== undefined ? { logger: hostConfig.logger } : {}),
    ...(hostConfig.pythonBinary !== undefined ? { pythonBinary: hostConfig.pythonBinary } : {}),
  });

  return {
    async runCommandInSandbox(request: RunCommandInSandboxRequest): Promise<RunCommandInSandboxResult> {
      // R11-02 / R12-02 (A1 #2, A2 #1, #5 / D-11): Reject ANY non-D-11 key AND invalid timeout_ms BEFORE
      // touching TRUSTED.lock, snapshot, or launcher! All host policies/probes/dataDir/secrets come ONLY from hostConfig.
      if (!hasOnlyAllowedSandboxRequestKeys(request)) {
        return failAdmission("invalid_request");
      }
      if (request.timeout_ms !== undefined && !isValidCommandTimeoutMs(request.timeout_ms)) {
        return failAdmission("invalid_request");
      }
      if (request.sandbox === "container") {
        return failAdmission("container_not_implemented");
      }
      const trust = resolveSandboxTrustInputs(request, hostConfig.repoRoot);
      if (!trust.ok) {
        return failAdmission(trust.reason);
      }
      const res = await trustedRunner.runTrustedCommand({
        lockEntry: trust.lockEntry,
        manifestBytes: trust.manifestBytes,
        ...(request.scenario !== undefined ? { scenario: request.scenario } : {}),
        ...(request.command_id !== undefined ? { command_id: request.command_id } : {}),
        ...(request.argv_sha256 !== undefined ? { argv_sha256: request.argv_sha256 } : {}),
        ...(request.work_dir !== undefined ? { srcDir: request.work_dir } : {}),
        ...(request.sandbox !== undefined ? { sandbox: request.sandbox } : {}),
        ...(request.timeout_ms !== undefined ? { timeoutMs: request.timeout_ms } : {}),
        ...(request.signal !== undefined ? { signal: request.signal } : {}),
        lifecycleRole: "precheck",
      });
      if (!res.ok) {
        return res;
      }
      // R9-08 (A1 #9 / A2 #10 / Design D-11): Strip raw stdout/stderr from public runCommandInSandbox result;
      // deliver ONLY redacted output_tail and structured exit/tree metadata!
      return {
        ok: true,
        exit_code: res.exit_code,
        signal: res.signal,
        output_tail: res.output_tail,
        ...(res.timedOut !== undefined ? { timedOut: res.timedOut } : {}),
        groupEmpty: res.groupEmpty,
        tree_hash: res.tree_hash,
        ...(res.write_confinement !== undefined ? { write_confinement: res.write_confinement } : {}),
      };
    },
  };
}

export async function runCommandInSandbox(
  request: RunCommandInSandboxRequest,
): Promise<RunCommandInSandboxResult> {
  if (!hasOnlyAllowedSandboxRequestKeys(request)) {
    return failAdmission("invalid_request");
  }
  if (request.timeout_ms !== undefined && !isValidCommandTimeoutMs(request.timeout_ms)) {
    return failAdmission("invalid_request");
  }
  if (request.sandbox === "container") {
    return failAdmission("container_not_implemented");
  }
  const procCwd = (process as unknown as { cwd?: () => string }).cwd;
  const hostRepoRoot = typeof procCwd === "function" ? procCwd() : "";
  if (!hostRepoRoot) {
    return failAdmission("missing_lock_entry");
  }
  return createSandboxCommandRunner({ repoRoot: hostRepoRoot }).runCommandInSandbox(request);
}
