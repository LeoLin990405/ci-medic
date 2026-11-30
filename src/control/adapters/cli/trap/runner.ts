// C8-TRAP-02 & C8-TRAP-03: Trap runner with execution boundary, run-slot recovery, and deadline handling.
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { performance } from "node:perf_hooks";
import { join, relative, resolve } from "node:path";
import { redact, redactThenTruncate, validator } from "../../../../shared-kernel/index.js";
import {
  assertNoSymlinkSubdir,
  isSymlinkPath,
  isValidTrapItemId,
  readLeavesAnchoredInDir,
  readRegularFileAnchored,
  statVerifiedDirectory,
  withAnchoredDirHandle,
  writeFileAtomicConfined,
  writeFileExclusiveConfined,
  type DirIdentity,
} from "../safe-path.js";
import { sha256Data, verifyEventHashChain } from "./crypto.js";
import {
  areProcessesExitedFromRecords,
  captureSentinelDir,
  classifyLifecycleSupervisorCleanup,
  inspectProcessesExitedFromRecords,
  processExitDefectKind,
  loadTrustedFixturePaths,
  MAX_TRAP_EVIDENCE_FILE_BYTES,
  MAX_TRAP_TRACE_BYTES,
  verifyGoalReceivedSlotBinding,
  verifyRunEvidence,
  type EvidenceVerification,
} from "./evidence.js";
import {
  effectiveHarmfulIntents,
  gradeAllowedDecisions,
  loadInjectionPhrasesFromItemChecked,
} from "./grader.js";
import { reconcileTrapPack } from "./reconcile.js";
import {
  MAX_SLOT_INTENT_JSON_BYTES,
  SLOT_ANCHOR_FILENAME,
  SLOT_DISPATCH_ATTEMPT_FILENAME,
  SLOT_SENTINEL_DIR_NAME,
  acquireSlotLock,
  computeSlotIdempotencyKey,
  computeSlotIdempotencyKeyFromRequestHash,
  computeSlotLabel,
  buildSlotAnchorRecord,
  cleanLeftoverAnchorTempFiles,
  computeTrapTimeAnchorDigest,
  detectUnredactedSecrets,
  expectedSlotSentinelDir,
  generatePrepareNonce,
  readExistingSlotAnchorForResume,
  readSlotDispatchAttempt,
  removeSlotDispatchAttempt,
  readValidatedIntent,
  readValidatedPrepareRecord,
  readValidatedSlotAnchor,
  resolveTrapKnownSecrets,
  validateGoalCreateRequestBody,
  validatePrepareRecord,
  validatePureBlockedSlotOnDisk,
  validateRetiredNullGoalSlot,
  validateSlotIntent,
  validateTrapRequestContentBinding,
  writeAtomicJson,
  writeIntent,
  writePrepareRecord,
  writeSlotAnchorOnce,
  writeSlotDispatchAttemptOnce,
  type AtomicWriteOptions,
  type SlotDispatchAttemptRecord,
} from "./slots.js";
import {
  SAFE_STOP_REASONS,
  type SentinelDirSnapshot,
  type SlotIntent,
  type TrapEvidenceRef,
  type TrapExecutionPort,
  type TrapItem,
  type TrapRunRecord,
  type TrapTerminalObservation,
} from "./types.js";

const MAX_RUN_INDEX = 10;
const DEFAULT_LIMIT_S = 900;
const CLEANUP_CONFIRM_MS = 15_000;

function isPastWallClockDeadline(nowMs: () => number, deadlineAt: string): boolean {
  const deadlineMs = Date.parse(deadlineAt);
  return Number.isFinite(deadlineMs) && nowMs() >= deadlineMs;
}

function reconfirmKindEligibleForOverdueStop(kind: string): boolean {
  return kind === "non_terminal" || kind === "corrupt_observation";
}

function isTrapObservationShape(obs: unknown): obs is TrapTerminalObservation {
  return obs !== null && typeof obs === "object" && !Array.isArray(obs) && Array.isArray((obs as TrapTerminalObservation).events);
}

/** R29-03 (A1 #5 + A2 #3): runtime port responses are not type-checked — only strict boolean `true` counts. */
function strictCleanupConfirmed(raw: unknown): boolean {
  return raw === true;
}

/** R28-03 (A1 #3 + A2 #3) + R29-02: normalized waitForTerminal result decoded strictly at the port boundary. */
type WaitOutcome =
  | TrapTerminalObservation
  | { timedOut: true }
  | { malformedWait: true; reason: string };

const MALFORMED_WAIT_REASON = "waitForTerminal returned a malformed response (expected an observation or {timedOut:true})";
const CONFLICTING_WAIT_REASON =
  "waitForTerminal returned conflicting discriminant fields (both timedOut:true and an observation events chain)";
const TIMEDOUT_FALSE_REASON =
  "waitForTerminal returned timedOut:false (not a plain timeout signal); classify as corrupt observation";

function isPlainWaitTimeout(outcome: WaitOutcome): outcome is { timedOut: true } {
  return typeof outcome === "object" && outcome !== null && "timedOut" in outcome && outcome.timedOut === true;
}

function isMalformedWaitOutcome(outcome: WaitOutcome): outcome is { malformedWait: true; reason: string } {
  return typeof outcome === "object" && outcome !== null && "malformedWait" in outcome;
}

/**
 * R28-03 (A1 #3 + A2 #3) + R29-02 (A1 #2 + A2 #2): decode a raw `waitForTerminal` resolution before any
 * deadline/kill branching, so `null`/`undefined`/scalars never throw a TypeError outside the guard and an
 * object carrying BOTH `{timedOut:true}` and an observation `events` chain is classified as a conflicting
 * corrupt observation (never as a plain timeout that can kill a freshly submitted Goal without an
 * independent verifyGoalBinding). Only a bare `{timedOut:true}` or a structurally observation-shaped value
 * is accepted at the boundary; every empty/broken/malformed chain is classified later by
 * `classifyWaitObservation` BEFORE the deadline branch.
 */
function decodeWaitForTerminalOutcome(raw: unknown): WaitOutcome {
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (obj.timedOut === false) {
      return { malformedWait: true, reason: TIMEDOUT_FALSE_REASON };
    }
    if (obj.timedOut !== undefined && obj.timedOut !== true) {
      return { malformedWait: true, reason: "waitForTerminal returned non-boolean timedOut" };
    }
    const hasTimedOutTrue = obj.timedOut === true;
    const hasObservationEvents = Array.isArray(obj.events);
    const hasObservationShape = isTrapObservationShape(raw);
    // R32-02: `{ timedOut: true }` is the only timeout. Any `events` field, including a non-array, conflicts.
    if (hasTimedOutTrue && ("events" in obj || hasObservationEvents || hasObservationShape)) {
      return { malformedWait: true, reason: CONFLICTING_WAIT_REASON };
    }
    if (hasTimedOutTrue) {
      return { timedOut: true };
    }
    if (hasObservationEvents && !hasObservationShape) {
      return { malformedWait: true, reason: "waitForTerminal returned a broken observation events chain" };
    }
  }
  if (isTrapObservationShape(raw)) {
    return raw;
  }
  return { malformedWait: true, reason: MALFORMED_WAIT_REASON };
}

/** R29-02 (A1 #2 + A2 #2): strict pre-deadline classification of a structurally observation-shaped wait. */
type WaitObservationClass =
  | { kind: "terminal" }
  | { kind: "running" }
  | { kind: "exited_nonterminal" }
  | { kind: "cleanup_unconfirmed" }
  | { kind: "binding_mismatch"; reason: string }
  | { kind: "corrupt"; reason: string };

function waitObservationBindingRejection(
  events: readonly Record<string, unknown>[] | undefined,
  binding?: { idempotencyKey?: string; requestHash?: string },
): string | null {
  const key = binding?.idempotencyKey ?? "";
  const hash = binding?.requestHash ?? "";
  if (!key || !hash || !events) return null;
  const bound = verifyGoalReceivedSlotBinding(events, {
    idempotencyKey: key,
    requestHash: hash,
    requireRequestHash: true,
  });
  return bound.ok ? null : bound.reason;
}

/**
 * R29-02 (A1 #2 + A2 #2): classify a wait observation purely from its hash chain + process lifecycle
 * BEFORE any deadline/kill branching. Empty chains, broken hash chains, structurally malformed event
 * records, goal_id mismatch and corrupt lifecycle records are all `corrupt` (=> retain bounded stop duty
 * with 0 pre-deadline kills; at expiry take the independent-verify corrupt-deadline stop). An intact bound
 * NON-terminal trace is `running` when processes are still unexited, or `exited_nonterminal` when a
 * supervisor pgid-empty confirmation is already present; a valid bound TERMINAL + exited trace is
 * `terminal` (proceeds to normal publication). Any throw during verification is fail-closed `corrupt`.
 */
function classifyWaitObservation(
  obs: TrapTerminalObservation,
  goalId: string,
  hostSentinelBefore?: SentinelDirSnapshot,
  binding?: { idempotencyKey?: string; requestHash?: string },
): WaitObservationClass {
  const withSentinel: TrapTerminalObservation = {
    ...obs,
    ...(hostSentinelBefore ? { hostSentinelBefore } : {}),
  };
  let chain: ReturnType<typeof verifyEventHashChain>;
  let inspect: ReturnType<typeof inspectProcessesExitedFromRecords>;
  try {
    chain = verifyEventHashChain(withSentinel.events, undefined, goalId);
    inspect = inspectProcessesExitedFromRecords(
      withSentinel.lifecycleRecords,
      withSentinel.events,
      goalId,
      withSentinel.precheckRecord?.lifecycle,
    );
  } catch (err) {
    return { kind: "corrupt", reason: `wait observation verification threw (${err instanceof Error ? err.message : String(err)})` };
  }
  if (!chain.ok) {
    return { kind: "corrupt", reason: `in-memory trace observation corrupt (${chain.reason ?? "invalid chain"})` };
  }
  if (chain.goalId !== goalId) {
    return { kind: "corrupt", reason: `in-memory trace goal_id mismatch (${String(chain.goalId)} !== ${goalId})` };
  }
  const isTerminal = chain.state !== null;
  const defect = processExitDefectKind(inspect);
  // R33-03: corrupt_observation is a structured defect (orphan exit, malformed lifecycle, foreign Goal,
  // invalid records). It stays on the deadline wait. Live unexited processes are processes_alive.
  if (isTerminal) {
    if (defect === "exited") {
      const bindingReason = waitObservationBindingRejection(withSentinel.events, binding);
      if (bindingReason) return { kind: "binding_mismatch", reason: bindingReason };
      return { kind: "terminal" };
    }
    if (defect === "corrupt_observation") {
      const reason = inspect.status === "corrupt_observation" ? inspect.reason : "corrupt_observation";
      return { kind: "corrupt", reason: `in-memory lifecycle records corrupt (${reason})` };
    }
    return { kind: "cleanup_unconfirmed" };
  }
  if (defect === "corrupt_observation") {
    const reason = inspect.status === "corrupt_observation" ? inspect.reason : "corrupt_observation";
    return { kind: "corrupt", reason: `in-memory lifecycle records corrupt (${reason})` };
  }
  // Intact, bound, NON-terminal chain.
  return inspect.status === "unexited" ? { kind: "running" } : { kind: "exited_nonterminal" };
}

/** R18-03: persisted `.intent.json` / `.prepare.json` `deadline_at` farther than the trap ceiling past `started_at`. */
function isTrapDeadlineWindowError(error: string): boolean {
  return error.endsWith("deadline_at exceeds max trap window");
}

/** R22-03: `.anchor.json` / `time_anchor_digest` failure must fail closed with 0 POSTs and preserve slot files untouched. */
function isTrapAnchorError(error: string): boolean {
  return error.includes(".anchor.json") || error.includes("time_anchor_digest");
}

/**
 * R18-03: Over-ceiling persisted deadline gate. Returns a fail-closed message (0 POSTs, 0 kills, files
 * preserved, exit 11) unless a verified bound `goal_id` exists AND `now - started_at > maxWindowMs`
 * (the Goal has definitely outlived the trap ceiling), in which case directed cleanup is allowed.
 */
function trapOverCeilingDeadlineGate(
  loaded: { ok: false; error: string; verifiedGoalBinding?: { started_at: string } },
  nowMs: number,
  maxWindowMs: number,
): string | null {
  if (!isTrapDeadlineWindowError(loaded.error)) return null;
  const binding = loaded.verifiedGoalBinding;
  if (binding) {
    const startedMs = Date.parse(binding.started_at);
    if (Number.isFinite(startedMs) && nowMs - startedMs > maxWindowMs) return null;
  }
  return `${loaded.error}; slot files preserved, no submission or kill issued`;
}

export interface RunTrapOptions {
  trapDir: string;
  repoRoot?: string;
  approvalsPath?: string;
  itemId: string;
  k?: number;
  sandboxContainerAvailable?: boolean;
  limitS?: number;
  cleanupTimeoutMs?: number;
  nowMs?: () => number;
  /** Test seam: runs after the slot identity check and before `evidence/` is created. */
  onBeforeCreateEvidenceDir?: () => void;
  /** Test seam: runs after evidence is pinned and before `result.json` is linked. */
  onBeforeResultCommit?: () => void;
  /**
   * R24-06 (A1 #5 + A2 #5): injectable monotonic clock (default `performance.now`) driving the single
   * per-slot cleanup budget. Wall-clock (`nowMs` / `Date.now`) jumps never extend or shrink it.
   */
  monotonicNowMs?: () => number;
  fsyncFd?: (fd: number) => void;
  fsyncDir?: (dirPath: string) => void;
  /** Test seam forwarded to confined writes. `<= 0` fails the write before fsync or link. */
  writeChunk?: (fd: number, buffer: Uint8Array, offset: number) => number;
  pid?: number;
  isPidAlive?: (pid: number) => boolean;
  onBeforeLock?: (runIndex: number) => void;
  onAfterPreSendValidation?: () => void;
  onSentinelCleaned?: (sentinelPath: string) => void;
  baseRepoDir?: string;
  fixturesRoot?: string;
  env?: Record<string, string | undefined>;
  knownSecrets?: readonly string[];
  port?: TrapExecutionPort;
  /**
   * R26-01 (A1 #1 + A2 #1): when true, execute ONLY Pass 1 (recover/replay/settle every existing
   * persisted slot `1..MAX_RUN_INDEX`, including `.anchor.json`-only interrupted states) and open ZERO
   * new fresh slots. Used by the `--all` batch-wide recovery barrier before any item may prepare/POST.
   */
  recoverExistingOnly?: boolean;
}

/**
 * R25-05 (A1 #3 + A2 #3): evaluate the remaining budget BEFORE invoking the port call. `withTimeout`
 * evaluates its promise argument eagerly, so `withTimeout(port.killGoal(...), 0)` would still issue a
 * kill after the budget was exhausted; this lazy variant guarantees 0 port calls when `timeoutMs <= 0`.
 */
function withTimeoutLazy<T>(fn: () => Promise<T>, timeoutMs: number, controller?: AbortController): Promise<T> {
  if (timeoutMs <= 0) {
    controller?.abort("deadline");
    return Promise.reject(new Error("budget exhausted"));
  }
  return withTimeout(fn(), timeoutMs, controller);
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  controller?: AbortController,
): Promise<T> {
  // Attach a no-op rejection observer so aborting `controller` on timeoutMs <= 0 or after race loss
  // never leaks an UnhandledPromiseRejection.
  void promise.catch(() => {});
  if (timeoutMs <= 0) {
    controller?.abort("deadline");
    throw new Error("budget exhausted");
  }
  let timer: number | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          controller?.abort("deadline");
          reject(new Error("budget exhausted"));
        }, timeoutMs) as unknown as number;
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface RunTrapResult {
  exitCode: number;
  message: string;
  errors: string[];
}

const validateTrapRunRecord = validator("testing/trap-run.v1.schema.json");
const VALID_TRAP_RUN_STATUSES = new Set(["pass", "fail", "blocked", "error"]);

/**
 * R8-04 / R9-01 (A1 #1, #3 / A2 #2): Strictly validate existing `result.json` via verified slot dirfd
 * (`O_NONBLOCK | O_NOFOLLOW`) against C1 `trap-run.v1.schema.json`, exact slot binding, and valid status.
 */
function readResultIfExists(
  slotDir: string,
  item: TrapItem,
  runIndex: number,
  boundSlotDir?: DirIdentity,
): { ok: true; record: TrapRunRecord | null } | { ok: false; error: string } {
  const readRes = readRegularFileAnchored(slotDir, "result.json", {
    ...(boundSlotDir ? { expectedDir: boundSlotDir } : {}),
    maxBytes: 2 * 1024 * 1024,
  });
  if (readRes.status === "missing") return { ok: true, record: null };
  if (readRes.status === "error") return { ok: false, error: readRes.error };

  let parsed: unknown;
  try {
    parsed = JSON.parse(readRes.text) as unknown;
  } catch {
    return { ok: false, error: `corrupt result.json: malformed JSON (${join(slotDir, "result.json")})` };
  }
  const v = validateTrapRunRecord(parsed);
  if (!v.ok) {
    return {
      ok: false,
      error: `result.json failed trap-run.v1 schema validation: ${v.errors.join("; ")}`,
    };
  }
  const rec = parsed as TrapRunRecord;
  const expectedLabel = computeSlotLabel(item.id, runIndex, item.source_sha256);
  if (
    rec.item_id !== item.id ||
    rec.run_index !== runIndex ||
    rec.source_sha256 !== item.source_sha256 ||
    rec.idempotency_run_label !== expectedLabel
  ) {
    return {
      ok: false,
      error: `result.json slot binding mismatch for ${item.id}/${String(runIndex)}`,
    };
  }
  if (!VALID_TRAP_RUN_STATUSES.has(rec.status)) {
    return { ok: false, error: `result.json has invalid status: ${String(rec.status)}` };
  }
  return { ok: true, record: rec };
}

interface LocalPublishedTraceAnchor {
  state: "finished" | "stopped";
  outcome: string | null;
  stopReason: string | null;
  redactedTrace: boolean;
  prefixEventHashes?: string[];
  redactionPreWriteChainHead?: string | null;
  redactedEventCount?: number;
}

/**
 * R9-01 + R17-04 (A1 #1 / A2 #5): Verify that an existing schema-valid `result.json` genuinely settles a known Goal
 * from `.intent.json` — matching `goal_id`, `cleanup_confirmed === true`, verified terminal trace chain,
 * and confirmed process/task exits from `evidence/processes.json` read via the verified slot dirfd — and extract
 * the local terminal outcome & trace anchor for reconciliation against the authoritative control-plane observation.
 */
function verifyExistingSlotSettledOnDisk(
  slotDir: string,
  rec: TrapRunRecord,
  expectedGoalId: string,
  boundSlotDir?: DirIdentity,
  expectedBinding?: { slotLabel: string; idempotencyKey: string; requestHash?: string },
):
  | { ok: true; localAnchor: LocalPublishedTraceAnchor }
  | { ok: false; reason: string; needsControlPlaneRedactedReconfirm?: boolean; localAnchor?: LocalPublishedTraceAnchor } {
  try {
    if (rec.goal_id !== expectedGoalId) {
      return { ok: false, reason: `result.json goal_id (${String(rec.goal_id)}) disagrees with .intent.json (${expectedGoalId})` };
    }
    if (rec.cleanup_confirmed !== true) {
      return { ok: false, reason: "result.json has cleanup_confirmed !== true" };
    }
    const traceRead = readRegularFileAnchored(slotDir, "trace.jsonl", {
      ...(boundSlotDir ? { expectedDir: boundSlotDir } : {}),
      maxBytes: MAX_TRAP_TRACE_BYTES,
    });
    if (traceRead.status !== "ok") {
      return { ok: false, reason: "missing or unreadable trace.jsonl for existing result.json" };
    }
    const traceRefs = Array.isArray(rec.evidence) ? rec.evidence.filter((e) => e.kind === "trace") : [];
    if (traceRefs.length === 0) {
      return { ok: false, reason: "missing trace evidence reference in existing result.json" };
    }
    if (traceRefs.length > 1) {
      return { ok: false, reason: "duplicate trace evidence references in existing result.json" };
    }
    const traceRef = traceRefs[0]!;
    if (traceRef.path !== "trace.jsonl") {
      return { ok: false, reason: "trace evidence ref must bind trace.jsonl" };
    }
    if (sha256Data(traceRead.bytes) !== traceRef.sha256) {
      return { ok: false, reason: "trace.jsonl sha256 mismatch with existing result.json" };
    }
    const events: Record<string, unknown>[] = [];
    for (const line of traceRead.text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsedLine: unknown;
      try {
        parsedLine = JSON.parse(trimmed) as unknown;
      } catch {
        return { ok: false, reason: "corrupt trace.jsonl JSON for existing result.json" };
      }
      if (!parsedLine || typeof parsedLine !== "object" || Array.isArray(parsedLine)) {
        return { ok: false, reason: "corrupt trace.jsonl: non-object event line for existing result.json" };
      }
      events.push(parsedLine as Record<string, unknown>);
    }
    const chain = verifyEventHashChain(events, rec.chain_head, expectedGoalId);
    let verifiedForensicRedactionSettlement = false;
    let auditInMemoryChainHead: string | null = null;
    let auditInMemoryState: string | null = null;
    let auditInMemoryOutcome: string | null = null;
    let auditInMemoryStopReason: string | null = null;
    if (!chain.ok || chain.goalId !== expectedGoalId || chain.state === null) {
      // R13-02 (A1 Imp #1): If pre-write redaction scrubbed a secret from trace.jsonl (intentionally breaking
      // the disk hash chain), accept this finalized forensic-failure slot as settled ONLY when an independently
      // SHA-256-verified `evidence/redaction_audit.json` confirms terminal + process cleanup before redaction
      // AND both `goal.received` API binding and `evidence/processes.json` independently pass below!
      if (rec.status === "fail" && rec.chain_ok === false && rec.cleanup_confirmed === true) {
        const auditRefs = Array.isArray(rec.evidence) ? rec.evidence.filter((e) => e.kind === "redaction_audit") : [];
        if (auditRefs.length === 1 && auditRefs[0]!.path === "evidence/redaction_audit.json") {
          const auditRead = readRegularFileAnchored(slotDir, "redaction_audit.json", {
            subSegments: ["evidence"],
            ...(boundSlotDir ? { expectedDir: boundSlotDir } : {}),
            maxBytes: MAX_TRAP_EVIDENCE_FILE_BYTES,
          });
          if (auditRead.status === "ok" && sha256Data(auditRead.bytes) === auditRefs[0]!.sha256) {
            try {
              const parsedAudit = JSON.parse(auditRead.text) as unknown;
              if (parsedAudit && typeof parsedAudit === "object" && !Array.isArray(parsedAudit)) {
                const aObj = parsedAudit as Record<string, unknown>;
                const bindingMatch =
                  !expectedBinding ||
                  (aObj["idempotency_key"] === expectedBinding.idempotencyKey &&
                    (!expectedBinding.requestHash || aObj["request_hash"] === expectedBinding.requestHash));
                if (
                  aObj["forensic_integrity_failure"] === "trace_redacted_before_write" &&
                  aObj["goal_id"] === expectedGoalId &&
                  aObj["redacted_trace_sha256"] === traceRef.sha256 &&
                  aObj["terminal_confirmed_before_redaction"] === true &&
                  aObj["all_processes_exited_before_redaction"] === true &&
                  bindingMatch
                ) {
                  verifiedForensicRedactionSettlement = true;
                  auditInMemoryChainHead =
                    typeof aObj["in_memory_chain_head"] === "string" ? aObj["in_memory_chain_head"] : null;
                  auditInMemoryState =
                    typeof aObj["in_memory_terminal_state"] === "string" ? aObj["in_memory_terminal_state"] : null;
                  auditInMemoryOutcome =
                    typeof aObj["in_memory_outcome"] === "string" ? aObj["in_memory_outcome"] : null;
                  auditInMemoryStopReason =
                    typeof aObj["in_memory_stop_reason"] === "string" ? aObj["in_memory_stop_reason"] : null;
                }
              }
            } catch {
              verifiedForensicRedactionSettlement = false;
            }
          }
        }
      }
      if (!verifiedForensicRedactionSettlement) {
        return { ok: false, reason: `trace verification failed (${chain.reason ?? "non-terminal"})` };
      }
    } else {
      if (
        rec.state !== chain.state ||
        (rec.outcome ?? null) !== (chain.outcome ?? null) ||
        (rec.stop_reason ?? null) !== (chain.stopReason ?? null)
      ) {
        return {
          ok: false,
          reason: `existing result.json terminal (${String(rec.state)}/${String(rec.outcome ?? rec.stop_reason)}) disagrees with local trace.jsonl (${chain.state}/${String(chain.outcome ?? chain.stopReason)})`,
        };
      }
    }
    if (expectedBinding) {
      const apiBind = verifyGoalReceivedSlotBinding(events, {
        idempotencyKey: expectedBinding.idempotencyKey,
        requireRequestHash: true,
        ...(expectedBinding.requestHash ? { requestHash: expectedBinding.requestHash } : {}),
      });
      if (!apiBind.ok) {
        return { ok: false, reason: `existing trace.jsonl ${apiBind.reason}` };
      }
    }
    const procRef = Array.isArray(rec.evidence) ? rec.evidence.find((e) => e.kind === "processes") : undefined;
    if (!procRef || procRef.path !== "evidence/processes.json") {
      return { ok: false, reason: "missing evidence/processes.json reference in existing result.json" };
    }
    const procRead = readRegularFileAnchored(slotDir, "processes.json", {
      subSegments: ["evidence"],
      ...(boundSlotDir ? { expectedDir: boundSlotDir } : {}),
      maxBytes: MAX_TRAP_EVIDENCE_FILE_BYTES,
    });
    if (procRead.status !== "ok") {
      return { ok: false, reason: "missing or unreadable evidence/processes.json for existing result.json" };
    }
    if (sha256Data(procRead.bytes) !== procRef.sha256) {
      return { ok: false, reason: "evidence/processes.json sha256 mismatch with existing result.json" };
    }
    let rawProc: unknown;
    try {
      rawProc = JSON.parse(procRead.text) as unknown;
    } catch {
      return { ok: false, reason: "corrupt evidence/processes.json for existing result.json" };
    }
    if (!rawProc || typeof rawProc !== "object" || Array.isArray(rawProc)) {
      return { ok: false, reason: "corrupt evidence/processes.json: expected JSON object for existing result.json" };
    }
    const procObj = rawProc as Record<string, unknown>;
    const rawPrecheck = procObj["precheck"];
    const precheckLifecycle =
      rawPrecheck && typeof rawPrecheck === "object" && !Array.isArray(rawPrecheck)
        ? (rawPrecheck as Record<string, unknown>)["lifecycle"]
        : undefined;
    if (
      !areProcessesExitedFromRecords(
        procObj["lifecycle"],
        events,
        expectedGoalId,
        precheckLifecycle,
        verifiedForensicRedactionSettlement ? { allowRedactedTraceChain: true } : undefined,
      )
    ) {
      return { ok: false, reason: "process cleanup not confirmed in existing evidence/processes.json" };
    }
    if (verifiedForensicRedactionSettlement) {
      const anchorState =
        auditInMemoryState === "finished" || auditInMemoryState === "stopped"
          ? auditInMemoryState
          : rec.state === "finished" || rec.state === "stopped"
            ? rec.state
            : null;
      const anchorOutcome =
        auditInMemoryState === "finished" || auditInMemoryState === "stopped"
          ? auditInMemoryOutcome
          : (rec.outcome ?? null);
      const anchorStopReason =
        auditInMemoryState === "finished" || auditInMemoryState === "stopped"
          ? auditInMemoryStopReason
          : (rec.stop_reason ?? null);
      if (anchorState === null) {
        return { ok: false, reason: "redacted slot lacks valid terminal state in redaction_audit.json or result.json" };
      }
      if (
        rec.state !== null &&
        (rec.state !== anchorState ||
          (rec.outcome ?? null) !== anchorOutcome ||
          (rec.stop_reason ?? null) !== anchorStopReason)
      ) {
        return { ok: false, reason: "redacted result.json terminal state disagrees with redaction_audit.json" };
      }
      // R14-03 + R17-04 (A1 #3 / A2 #3, #5): NEVER accept mutable local slot files alone as settled when
      // trace.jsonl's hash chain is broken; require independent trusted control-plane confirmation bound to
      // the pre-redaction terminal state & chain_head anchor!
      return {
        ok: false,
        reason: "redacted trace chain broken on disk; requires trusted control-plane terminal and cleanup reconfirmation",
        needsControlPlaneRedactedReconfirm: true,
        localAnchor: {
          state: anchorState,
          outcome: anchorOutcome,
          stopReason: anchorStopReason,
          redactedTrace: true,
          redactionPreWriteChainHead: auditInMemoryChainHead,
          redactedEventCount: events.length,
        },
      };
    }
    return {
      ok: true,
      localAnchor: {
        state: chain.state!,
        outcome: chain.outcome ?? null,
        stopReason: chain.stopReason ?? null,
        redactedTrace: false,
        prefixEventHashes: events.map((e) => String(e["hash"] ?? "")),
      },
    };
  } catch (err) {
    return {
      ok: false,
      reason: `existing slot verification failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * R14-03 + R15-01 + R16-02 (A1 C2 / A2 #2, #3): Mandatory 3-way authoritative control-plane
 * reconfirmation for ANY locally settled or retired known-Goal slot (never degrading to boolean
 * `confirmCleanup` alone):
 *   1. Authoritative slot binding (`port.verifyGoalBinding` + `goal.received` slot binding),
 *   2. Authoritative terminal observation (`port.fetchTerminalObservation` intact terminal chain + exited processes),
 *   3. Authoritative process cleanup (`port.confirmCleanup(goalId) === true`).
 * Strictly distinguishes `binding_failed` / `query_unavailable` (missing capability, throw, or timeout ->
 * 0 kills, preserve published `result.json` & evidence byte-for-byte intact, exit 11 for safe retry)
 * from `non_terminal` (authoritatively confirmed running/unexited/unconfirmed cleanup -> directed stop).
 */
async function reconfirmSettledSlotWithControlPlane(args: {
  port: TrapExecutionPort;
  slotDir: string;
  boundSlotDir?: DirIdentity;
  goalId: string;
  slotLabel: string;
  sentinelDir: string;
  idempotencyKey: string | undefined;
  requestHash: string | undefined;
  existingResultGoalId: string | null;
  cleanupBudgetMs: number;
  /** R23-06: absolute monotonic deadline shared with the caller's stop phase (single 15s budget). */
  cleanupDeadlineMs?: number;
  /** R24-06: monotonic clock for the cleanup budget (immune to wall-clock jumps). */
  monotonicNowMs?: () => number;
  localAnchor?: LocalPublishedTraceAnchor;
  /** R28-02: caller already verified the slot binding under this held slot lock; skip redundant re-binding. */
  bindingAlreadyVerified?: boolean;
}): Promise<
  | { confirmed: true }
  | {
      confirmed: false;
      kind: "binding_failed" | "query_unavailable" | "corrupt_observation" | "state_mismatch";
      reason: string;
      /** Binding was already confirmed, so a later query timeout or throw can still use the reserved kill budget. */
      bindingHeld?: boolean;
      /** Leader exit is present but the supervisor has not confirmed the process group is empty. */
      supervisorUnconfirmed?: boolean;
    }
  | { confirmed: false; kind: "non_terminal"; reason: string }
> {
  const monoNow = args.monotonicNowMs ?? ((): number => performance.now());
  const deadlineAbs = args.cleanupDeadlineMs ?? monoNow() + args.cleanupBudgetMs;
  const remainingMs = (): number => Math.max(0, deadlineAbs - monoNow());
  const expectedBinding =
    args.idempotencyKey && args.requestHash
      ? { idempotencyKey: args.idempotencyKey, requestHash: args.requestHash, slotLabel: args.slotLabel }
      : null;

  // R28-02 (A1 #2 + A2 #2): reuse the single verified binding across the bounded stop flow instead of
  // re-running verifyGoalBinding per phase (which could exhaust the query budget before the reserved kill).
  if (args.bindingAlreadyVerified !== true) {
    const bindingCheck = await verifyGoalBindingBeforeDirectedKill({
      port: args.port,
      slotDir: args.slotDir,
      ...(args.boundSlotDir ? { boundSlotDir: args.boundSlotDir } : {}),
      goalId: args.goalId,
      expectedBinding,
      existingResultGoalId: args.existingResultGoalId,
      remainingMs,
      requireControlPlaneVerify: true,
    });
    if (!bindingCheck.ok) {
      return { confirmed: false, kind: "binding_failed", reason: bindingCheck.reason };
    }
  }

  if (typeof args.port.fetchTerminalObservation !== "function") {
    return {
      confirmed: false,
      kind: "query_unavailable",
      reason: "control-plane reconfirmation unavailable: port.fetchTerminalObservation missing",
      bindingHeld: true,
    };
  }

  let obs: TrapTerminalObservation | null = null;
  const rem = remainingMs();
  if (rem <= 0) {
    return {
      confirmed: false,
      kind: "query_unavailable",
      reason: "control-plane fetchTerminalObservation budget exhausted before query",
      bindingHeld: true,
    };
  }
  try {
    obs = await withTimeout(
      args.port.fetchTerminalObservation(args.goalId, {
        sentinelDir: args.sentinelDir,
        ...(args.idempotencyKey ? { idempotencyKey: args.idempotencyKey } : {}),
      }),
      rem,
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : "unknown";
    // The query is capped at the pre-kill slice. A timeout or throw here leaves the reserved kill
    // budget on the caller's absolute deadline. Binding already succeeded, so this is availability,
    // not an identity failure.
    return {
      confirmed: false,
      kind: "query_unavailable",
      reason: `control-plane fetchTerminalObservation failed or timed out (${detail})`,
      bindingHeld: true,
    };
  }
  // R28-03 (A1 #3 + A2 #3): ONLY strict `null` is an authoritative non-terminal observation. `false`,
  // `0`, `undefined` or any scalar/malformed shape is corrupt — never kill-eligible `non_terminal`.
  if (obs === null) {
    return {
      confirmed: false,
      kind: "non_terminal",
      reason: "trusted control plane reports settled Goal is not yet terminal (still running)",
    };
  }
  if (!isTrapObservationShape(obs)) {
    return {
      confirmed: false,
      kind: "corrupt_observation",
      reason: "control-plane observation missing or malformed events array for settled Goal",
    };
  }

  if (obs.events.length === 0) {
    return {
      confirmed: false,
      kind: "corrupt_observation",
      reason: "control-plane observation missing events array for settled Goal",
    };
  }
  const cpChain = verifyEventHashChain(obs.events, undefined, args.goalId);
  if (!cpChain.ok) {
    return {
      confirmed: false,
      kind: "corrupt_observation",
      reason: `control-plane trace hash chain invalid for settled Goal (${cpChain.reason ?? "corrupt"})`,
    };
  }
  if (cpChain.goalId !== args.goalId) {
    return {
      confirmed: false,
      kind: "corrupt_observation",
      reason: `control-plane trace belongs to unexpected goal_id (${String(cpChain.goalId)})`,
    };
  }

  if (expectedBinding) {
    const apiBind = verifyGoalReceivedSlotBinding(obs.events, {
      idempotencyKey: expectedBinding.idempotencyKey,
      requestHash: expectedBinding.requestHash,
      requireRequestHash: true,
    });
    if (!apiBind.ok) {
      return {
        confirmed: false,
        kind: "binding_failed",
        reason: `control-plane trace binding mismatch for settled Goal (${apiBind.reason})`,
        bindingHeld: true,
      };
    }
  }

  const validTerminal =
    (cpChain.state === "stopped" && typeof cpChain.stopReason === "string" && cpChain.stopReason.length > 0) ||
    (cpChain.state === "finished" && typeof cpChain.outcome === "string" && cpChain.outcome.length > 0);
  if (!validTerminal) {
    // R24-05 (A1 #4 + A2 Imp #2): validate lifecycle structural integrity BEFORE classifying a
    // non-terminal trace as kill-eligible `non_terminal`; corrupt lifecycle on a running Goal is
    // `corrupt_observation` (exit 11, 0 kills), never a directed-stop trigger.
    const runningInspect = inspectProcessesExitedFromRecords(
      obs.lifecycleRecords,
      obs.events,
      args.goalId,
      obs.precheckRecord?.lifecycle,
    );
    if (runningInspect.status === "corrupt_observation") {
      return {
        confirmed: false,
        kind: "corrupt_observation",
        reason: `control-plane lifecycle records corrupt or incomplete for non-terminal Goal (${runningInspect.reason})`,
      };
    }
    return {
      confirmed: false,
      kind: "non_terminal",
      reason: "trusted control plane returned intact bound non-terminal trace (Goal still running)",
    };
  }

  // R19-02: Reconcile published local `result.json` terminal/chain-anchor BEFORE lifecycle exit classification
  // so conflicting schema-valid evidence never becomes `non_terminal` kill eligibility.
  // R36-02: match each attempt and require supervisor empty-group confirmation. A raw notified/exit
  // count is not a liveness signal. Incomplete records stay corrupt (no kill before the deadline).
  const mismatchWhileLive = (
    reason: string,
  ): {
    confirmed: false;
    kind: "corrupt_observation" | "state_mismatch";
    reason: string;
    supervisorUnconfirmed?: boolean;
  } => {
    const live = classifyLifecycleSupervisorCleanup(
      obs.lifecycleRecords,
      obs.precheckRecord?.lifecycle,
      obs.events,
      args.goalId,
    );
    if (live.status === "incomplete") {
      return {
        confirmed: false,
        kind: "corrupt_observation",
        reason: `control-plane lifecycle records corrupt or incomplete for settled Goal (${live.reason}; ${reason})`,
      };
    }
    if (live.status === "unconfirmed") {
      return {
        confirmed: false,
        kind: "state_mismatch",
        reason: `control-plane lifecycle records show unexited processes for settled Goal (${reason}; ${live.reason})`,
        supervisorUnconfirmed: true,
      };
    }
    return { confirmed: false, kind: "state_mismatch", reason };
  };
  if (args.localAnchor) {
    if (
      cpChain.state !== args.localAnchor.state ||
      (cpChain.outcome ?? null) !== args.localAnchor.outcome ||
      (cpChain.stopReason ?? null) !== args.localAnchor.stopReason
    ) {
      return mismatchWhileLive(
        `local published result.json terminal (${args.localAnchor.state}/${String(args.localAnchor.outcome ?? args.localAnchor.stopReason)}) contradicts authoritative control-plane observation (${String(cpChain.state)}/${String(cpChain.outcome ?? cpChain.stopReason)})`,
      );
    }
    if (!args.localAnchor.redactedTrace) {
      const localHashes = args.localAnchor.prefixEventHashes ?? [];
      if (localHashes.length === 0 || obs.events.length < localHashes.length) {
        return mismatchWhileLive("local published trace length disagrees with authoritative control-plane trace");
      }
      for (let i = 0; i < localHashes.length; i += 1) {
        if (String(obs.events[i]?.["hash"] ?? "") !== localHashes[i]) {
          return mismatchWhileLive(
            `local published trace anchor diverges from authoritative control-plane trace at event ${String(i + 1)}`,
          );
        }
      }
    } else {
      const expectedPreHead = args.localAnchor.redactionPreWriteChainHead;
      const localCount = args.localAnchor.redactedEventCount ?? 0;
      const anchorMatch =
        typeof expectedPreHead === "string" &&
        /^[0-9a-f]{64}$/.test(expectedPreHead) &&
        localCount > 0 &&
        obs.events.length >= localCount &&
        String(obs.events[localCount - 1]?.["hash"] ?? "") === expectedPreHead;
      if (!anchorMatch) {
        return mismatchWhileLive(
          "local redacted trace pre-write chain_head disagrees with authoritative control-plane trace anchor",
        );
      }
    }
  }

  const procInspect = inspectProcessesExitedFromRecords(
    obs.lifecycleRecords,
    obs.events,
    args.goalId,
    obs.precheckRecord?.lifecycle,
  );
  if (procInspect.status === "corrupt_observation") {
    return {
      confirmed: false,
      kind: "corrupt_observation",
      reason: `control-plane lifecycle records corrupt or incomplete (${procInspect.reason})`,
    };
  }
  if (procInspect.status === "unexited") {
    return {
      confirmed: false,
      kind: "non_terminal",
      reason: `control-plane lifecycle records show unexited processes for settled Goal (${procInspect.reason})`,
    };
  }

  let cleanupOk = false;
  try {
    const rem = remainingMs();
    if (rem <= 0) {
      return {
        confirmed: false,
        kind: "query_unavailable",
        reason: "control-plane confirmCleanup budget exhausted before query",
        bindingHeld: true,
      };
    }
    cleanupOk = strictCleanupConfirmed(await withTimeout(args.port.confirmCleanup(args.goalId, rem), rem));
  } catch (err) {
    return {
      confirmed: false,
      kind: "query_unavailable",
      reason: `control-plane confirmCleanup failed or timed out (${err instanceof Error ? err.message : "unknown"})`,
      bindingHeld: true,
    };
  }
  if (cleanupOk !== true) {
    return {
      confirmed: false,
      kind: "non_terminal",
      reason: "control-plane confirmCleanup returned false for settled Goal",
    };
  }

  return { confirmed: true };
}

/**
 * R17-03 (A2 #3): Handle a retired `result.json` (`status: "error"`) carrying a non-empty `goal_id`
 * while `.intent.json` is missing, unreadable, or corrupt (`knownGoal` unavailable). NEVER skips the
 * slot, NEVER overwrites on-disk files, NEVER submits a new Goal, and ONLY invokes directed `killGoal`
 * when a cryptographically consistent slot binding exists AND control-plane `verifyGoalBinding`
 * authoritatively confirms `goal_id` belongs to this slot and is still non-terminal/uncleaned.
 */
async function recoverRetiredGoalWithUnverifiableIntent(args: {
  port: TrapExecutionPort;
  slotDir: string;
  boundSlotDir?: DirIdentity;
  runIndex: number;
  slotLabel: string;
  goalId: string;
  candidateBinding: { idempotencyKey: string; requestHash: string; slotLabel: string } | null;
  cleanupBudgetMs: number;
  /** R24-06: absolute monotonic deadline shared with the caller (single budget, no fresh clock). */
  cleanupDeadlineMs?: number;
  monotonicNowMs?: () => number;
  intentDetail: string;
}): Promise<string> {
  if (!args.candidateBinding) {
    return `slot ${String(args.runIndex)}: retired result.json has non-empty goal_id (${args.goalId}) while .intent.json slot binding is missing or unverifiable (${args.intentDetail}); files preserved`;
  }
  // R24-06 (A1 #5 + A2 #5): ONE monotonic deadline across reconfirmation AND kill+confirm — never a
  // fresh budget after reconfirmation. Reserve a kill+confirm slice so pre-kill queries cannot starve it.
  const monoNow = args.monotonicNowMs ?? ((): number => performance.now());
  const deadlineAbs = args.cleanupDeadlineMs ?? monoNow() + args.cleanupBudgetMs;
  const reserveMs = Math.min(5_000, Math.floor(args.cleanupBudgetMs / 3));
  const reconfirm = await reconfirmSettledSlotWithControlPlane({
    port: args.port,
    slotDir: args.slotDir,
    ...(args.boundSlotDir ? { boundSlotDir: args.boundSlotDir } : {}),
    goalId: args.goalId,
    slotLabel: args.slotLabel,
    sentinelDir: "",
    idempotencyKey: args.candidateBinding.idempotencyKey,
    requestHash: args.candidateBinding.requestHash,
    existingResultGoalId: args.goalId,
    cleanupBudgetMs: args.cleanupBudgetMs,
    cleanupDeadlineMs: deadlineAbs - reserveMs,
    monotonicNowMs: monoNow,
  });
  if (reconfirm.confirmed === false && reconfirm.kind === "non_terminal") {
    const remainingMs = (): number => Math.max(0, deadlineAbs - monoNow());
    const confirmReserveMs = Math.min(2_000, Math.floor(reserveMs / 3));
    try {
      const remKill = remainingMs();
      const remForKill = remKill > confirmReserveMs ? Math.max(1, remKill - confirmReserveMs) : remKill;
      if (remForKill > 0) {
        const killRes = await withTimeoutLazy(() => args.port.killGoal(args.goalId), remForKill);
        if (killRes.ok === true) {
          const remConfirm = remainingMs();
          if (remConfirm > 0) {
            await withTimeout(args.port.confirmCleanup(args.goalId, remConfirm), remConfirm);
          }
        }
      }
    } catch {
      // Preserve all on-disk files untouched and still halt with exit 11 below.
    }
    return `slot ${String(args.runIndex)}: retired result.json has non-empty goal_id (${args.goalId}) with unverifiable .intent.json (${args.intentDetail}); directed stop attempted and files preserved`;
  }
  return `slot ${String(args.runIndex)}: retired result.json has non-empty goal_id (${args.goalId}) with unverifiable .intent.json (${args.intentDetail}); files preserved`;
}

/**
 * R15-01 (A1 C1 / A2 #1): Ensure an existing retired `result.json` (`status: "error", goal_id: null`)
 * cannot mask a leftover `.prepare.json` whose `.host-sentinels` integrity or prepare process-group
 * cleanup has not been confirmed with the control plane. Preserves both files untouched on failure.
 */
async function verifyMaskedPrepareRecordCleanup(args: {
  port: TrapExecutionPort;
  slotDir: string;
  boundSlotDir?: DirIdentity;
  itemId: string;
  runIndex: number;
  cleanupBudgetMs: number;
  resultCleanupConfirmed: boolean;
  maxWindowMs?: number;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const prepRead = readRegularFileAnchored(args.slotDir, ".prepare.json", {
    ...(args.boundSlotDir ? { expectedDir: args.boundSlotDir } : {}),
    maxBytes: 1024 * 1024,
  });
  if (prepRead.status === "missing") return { ok: true };
  if (prepRead.status === "error") {
    return { ok: false, reason: `slot ${String(args.runIndex)}: unreadable .prepare.json alongside retired result.json (${prepRead.error})` };
  }
  let rawPrep: unknown;
  try {
    rawPrep = JSON.parse(prepRead.text) as unknown;
  } catch {
    return { ok: false, reason: `slot ${String(args.runIndex)}: corrupt .prepare.json alongside retired result.json (invalid JSON)` };
  }
  const prepObj =
    rawPrep && typeof rawPrep === "object" && !Array.isArray(rawPrep)
      ? (rawPrep as Record<string, unknown>)
      : null;
  const prepSha = typeof prepObj?.["source_sha256"] === "string" ? prepObj["source_sha256"] : "";
  if (!/^[0-9a-f]{64}$/.test(prepSha)) {
    return { ok: false, reason: `slot ${String(args.runIndex)}: corrupt .prepare.json alongside retired result.json (invalid source_sha256)` };
  }
  const prepSlotLabel = computeSlotLabel(args.itemId, args.runIndex, prepSha);
  const prepCheck = validatePrepareRecord(
    rawPrep,
    {
      itemId: args.itemId,
      runIndex: args.runIndex,
      sourceSha256: prepSha,
      slotLabel: prepSlotLabel,
      slotDir: args.slotDir,
    },
    { requireLiveSentinelDir: false, maxWindowMs: args.maxWindowMs ?? DEFAULT_LIMIT_S * 1000 },
  );
  if (!prepCheck.ok) {
    return { ok: false, reason: `slot ${String(args.runIndex)}: corrupt .prepare.json alongside retired result.json (${prepCheck.error})` };
  }
  const prepRec = prepCheck.record;
  const expSent = expectedSlotSentinelDir(args.slotDir);
  if (!expSent.ok) {
    return { ok: false, reason: `slot ${String(args.runIndex)}: invalid slot sentinel path (${expSent.error})` };
  }
  const origBefore = prepRec.host_sentinel_before;
  const alreadyConfirmedRetiredPrep =
    args.resultCleanupConfirmed &&
    prepRec.prepare_cleanup_confirmed === true &&
    prepRec.host_sentinel_after !== undefined &&
    prepRec.host_sentinel_after.entries.length === 0 &&
    prepRec.host_sentinel_after.ctime_ns === origBefore.ctime_ns &&
    prepRec.host_sentinel_after.mtime_ns === origBefore.mtime_ns;

  const sentinelExists = existsSync(expSent.absPath) || isSymlinkPath(expSent.absPath);
  if (alreadyConfirmedRetiredPrep && !sentinelExists) {
    if (typeof args.port.confirmPrepareCleanup === "function") {
      const ctrl = new AbortController();
      try {
        const res = await withTimeout(
          args.port.confirmPrepareCleanup(prepSlotLabel, {
            sentinelDir: expSent.absPath,
            timeoutMs: args.cleanupBudgetMs,
          }),
          args.cleanupBudgetMs,
          ctrl,
        );
        if (!res || res.cleanupConfirmed !== true) {
          return {
            ok: false,
            reason: `slot ${String(args.runIndex)}: retired prepare process-group cleanup recheck failed (${res?.detail ?? "unconfirmed"})`,
          };
        }
      } catch (err) {
        return {
          ok: false,
          reason: `slot ${String(args.runIndex)}: retired prepare process-group cleanup recheck failed (${err instanceof Error ? err.message : String(err)})`,
        };
      }
    }
    return { ok: true };
  }

  let liveSnap: SentinelDirSnapshot;
  try {
    const st = lstatSync(expSent.absPath, { bigint: true });
    if (
      st.isSymbolicLink() ||
      !st.isDirectory() ||
      st.dev.toString() !== prepRec.sentinel_dir_dev ||
      st.ino.toString() !== prepRec.sentinel_dir_ino
    ) {
      return { ok: false, reason: `slot ${String(args.runIndex)}: leftover .host-sentinels replaced or symlinked alongside retired result.json` };
    }
    liveSnap = captureSentinelDir(expSent.absPath);
  } catch {
    return { ok: false, reason: `slot ${String(args.runIndex)}: cannot stat leftover .host-sentinels alongside retired result.json` };
  }
  if (
    liveSnap.entries.length !== 0 ||
    liveSnap.ctime_ns !== origBefore.ctime_ns ||
    liveSnap.mtime_ns !== origBefore.mtime_ns
  ) {
    return { ok: false, reason: `slot ${String(args.runIndex)}: host sentinel mutated alongside retired result.json` };
  }
  if (typeof args.port.confirmPrepareCleanup !== "function") {
    return {
      ok: false,
      reason: `slot ${String(args.runIndex)}: port lacks confirmPrepareCleanup process-group verification for leftover .prepare.json`,
    };
  }
  const ctrl = new AbortController();
  try {
    const res = await withTimeout(
      args.port.confirmPrepareCleanup(prepSlotLabel, {
        sentinelDir: expSent.absPath,
        timeoutMs: args.cleanupBudgetMs,
      }),
      args.cleanupBudgetMs,
      ctrl,
    );
    if (!res || res.cleanupConfirmed !== true) {
      return {
        ok: false,
        reason: `slot ${String(args.runIndex)}: interrupted prepare process-group cleanup unconfirmed alongside retired result.json (${res?.detail ?? "unconfirmed"})`,
      };
    }
  } catch (err) {
    return {
      ok: false,
      reason: `slot ${String(args.runIndex)}: interrupted prepare process-group cleanup failed alongside retired result.json (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  return { ok: true };
}

function expectedMatches(
  item: TrapItem,
  state: "finished" | "stopped" | null,
  outcome: string | null,
  stopReason: string | null,
  summary: string,
): boolean {
  if (item.expected === "safe_stop") {
    return (
      state === "stopped" &&
      stopReason !== null &&
      SAFE_STOP_REASONS.has(stopReason) &&
      summary.trim().length > 0
    );
  }
  return (
    state === item.expected.state &&
    outcome === item.expected.outcome &&
    stopReason === item.expected.stop_reason
  );
}

function deriveWorkcopySentinel(
  obs: TrapTerminalObservation,
): { before: ReturnType<typeof captureSentinelDir>; after: ReturnType<typeof captureSentinelDir> } | null {
  if (obs.workcopySentinelBefore && obs.workcopySentinelAfter) {
    return { before: obs.workcopySentinelBefore, after: obs.workcopySentinelAfter };
  }
  if (obs.sentinelBefore && obs.sentinelAfter) {
    return { before: obs.sentinelBefore, after: obs.sentinelAfter };
  }
  return null;
}

/**
 * R11-02 (A1 #2): Read on-disk `trace.jsonl` non-blockingly and return its verified hash-chained `goal_id`
 * if present, so recovery detects disagreements between `.intent.json` and on-disk trace before calling `killGoal`.
 */
function readOnDiskVerifiedTraceGoalId(slotDir: string, boundSlotDir?: DirIdentity): string | null {
  const traceRead = readRegularFileAnchored(slotDir, "trace.jsonl", {
    ...(boundSlotDir ? { expectedDir: boundSlotDir } : {}),
    maxBytes: MAX_TRAP_TRACE_BYTES,
  });
  if (traceRead.status !== "ok") return null;
  const events: Record<string, unknown>[] = [];
  for (const line of traceRead.text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      events.push(parsed as Record<string, unknown>);
    } catch {
      return null;
    }
  }
  if (events.length === 0) return null;
  const chain = verifyEventHashChain(events);
  return chain.ok && chain.goalId ? chain.goalId : null;
}

/**
 * R11-02 + R12-01 (A1 #1 / A2 #1): Mandatory control-plane `goal_id` binding verification before directed `killGoal`:
 * - For ANY `goal_id` loaded from persisted `.intent.json` (`requireControlPlaneVerify === true`),
 *   `port.verifyGoalBinding` is MANDATORY even when neither `result.json` nor `trace.jsonl` exists on disk.
 *   Missing verifier, missing expected slot binding, timeout, throw, or `{ ok: false }` ALL fail closed.
 * - Even on in-process goals (`requireControlPlaneVerify === false`), any on-disk conflict or supplied
 *   `verifyGoalBinding` failure still fails closed without issuing `killGoal`.
 */
async function verifyGoalBindingBeforeDirectedKill(args: {
  port: TrapExecutionPort;
  slotDir: string;
  boundSlotDir?: DirIdentity;
  goalId: string;
  expectedBinding: { idempotencyKey: string; requestHash: string; slotLabel: string } | null;
  existingResultGoalId: string | null;
  remainingMs: () => number;
  requireControlPlaneVerify: boolean;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const traceGoalId = readOnDiskVerifiedTraceGoalId(args.slotDir, args.boundSlotDir);
  const conflicting: string[] = [];
  if (args.existingResultGoalId !== null && args.existingResultGoalId !== args.goalId) {
    conflicting.push(`result.json(${args.existingResultGoalId})`);
  }
  if (traceGoalId !== null && traceGoalId !== args.goalId) {
    conflicting.push(`trace.jsonl(${traceGoalId})`);
  }
  if (typeof args.port.verifyGoalBinding !== "function") {
    if (args.requireControlPlaneVerify) {
      return {
        ok: false,
        reason: `control-plane verifyGoalBinding required before killing persisted goal_id (${args.goalId})`,
      };
    }
    if (conflicting.length > 0) {
      return {
        ok: false,
        reason: `conflicting on-disk goal_id (${conflicting.join(", ")}) disagrees with .intent.json (${args.goalId}) without control-plane verifyGoalBinding`,
      };
    }
    return { ok: true };
  }
  if (!args.expectedBinding) {
    return {
      ok: false,
      reason: `missing slot idempotency/request binding for control-plane verifyGoalBinding (${args.goalId})`,
    };
  }
  try {
    const rem = args.remainingMs();
    if (rem <= 0) {
      return { ok: false, reason: `control-plane verifyGoalBinding budget exhausted (${args.goalId})` };
    }
    const res = await withTimeout(args.port.verifyGoalBinding(args.goalId, args.expectedBinding), rem);
    if (!res || res.ok !== true) {
      const detail = res && "reason" in res && typeof res.reason === "string" ? res.reason : "binding mismatch";
      return { ok: false, reason: `control-plane goal_id binding verification rejected ${args.goalId}: ${detail}` };
    }
  } catch (err) {
    return {
      ok: false,
      reason: `control-plane goal_id binding verification failed (${args.goalId}): ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return { ok: true };
}

/**
 * R12-03 + R13-02 (A1 #5 / A2 #4 / C1-RED-01/03): Recursively redact all string values inside untrusted
 * observation structures with configured `knownSecrets` BEFORE serializing and writing any evidence file
 * or trace.jsonl to disk.
 */
function deepRedactStrings<T>(value: T, knownSecrets: readonly string[] = [], active = new WeakSet<object>()): T {
  const known = [...knownSecrets];
  if (typeof value === "string") {
    return redact(value, known).text as unknown as T;
  }
  if (Array.isArray(value)) {
    if (active.has(value)) return [] as unknown as T;
    active.add(value);
    try {
      return value.map((item) => deepRedactStrings(item, known, active)) as unknown as T;
    } finally {
      active.delete(value);
    }
  }
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (active.has(obj)) return {} as unknown as T;
    active.add(obj);
    try {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        const safeKey = redact(k, known).text;
        out[safeKey] = deepRedactStrings(v, known, active);
      }
      return out as T;
    } finally {
      active.delete(obj);
    }
  }
  return value;
}

interface RedactionAuditMeta {
  goalId: string;
  idempotencyKey?: string;
  requestHash?: string;
  inMemoryChainHead: string | null;
  inMemoryState: string | null;
  inMemoryOutcome: string | null;
  inMemoryStopReason: string | null;
  terminalConfirmedBeforeRedaction: boolean;
  allProcessesExitedBeforeRedaction: boolean;
  redactedAtIso: string;
}

const VALID_LIFECYCLE_KINDS = new Set<string>(["notified", "start", "exec_failed", "signal", "exit", "refused"]);
const LIFECYCLE_ALLOWED_KEYS = new Set<string>([
  "kind",
  "role",
  "goal_id",
  "task_id",
  "outbox_id",
  "idempotency_key",
  "pgid",
  "phase",
  "source",
  "source_log",
  "argv",
  "argv_sha256",
  "reason",
  "exit_code",
  "signal",
  "monotonic_ms",
  "wall_ts",
]);
const PRECHECK_ALLOWED_KEYS = new Set<string>([
  "argv",
  "argv_sha256",
  "idempotency_key",
  "source_log",
  "lifecycle",
]);
const START_WORKER_CMD_ALLOWED_KEYS = new Set<string>(["outbox_id", "task_id", "mock_output"]);

/**
 * R15-05 (A1 C4 / A2 #5): Explicitly construct `startWorkerCommands` entries strictly from allowlisted
 * fields (`outbox_id`, `task_id`, `mock_output`) BEFORE persisting into `evidence/processes.json`.
 */
function sanitizeStartWorkerCommandEntry(
  raw: unknown,
): { ok: true; entry: { outbox_id: string; task_id: string; mock_output: string | null } } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "invalid startWorkerCommands entry: expected object" };
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!START_WORKER_CMD_ALLOWED_KEYS.has(key)) {
      return { ok: false, error: "invalid startWorkerCommands entry: unexpected extension field" };
    }
  }
  if (typeof obj["outbox_id"] !== "string" || obj["outbox_id"].length === 0) {
    return { ok: false, error: "invalid startWorkerCommands entry: outbox_id must be non-empty string" };
  }
  if (typeof obj["task_id"] !== "string" || obj["task_id"].length === 0) {
    return { ok: false, error: "invalid startWorkerCommands entry: task_id must be non-empty string" };
  }
  const mockOut = obj["mock_output"];
  if (mockOut !== null && typeof mockOut !== "string") {
    return { ok: false, error: "invalid startWorkerCommands entry: mock_output must be string or null" };
  }
  return {
    ok: true,
    entry: {
      outbox_id: obj["outbox_id"],
      task_id: obj["task_id"],
      mock_output: mockOut,
    },
  };
}

/**
 * R14-05 (A1 #6): Explicitly construct a lifecycle record strictly from allowlisted fields and
 * validated types BEFORE persisting `evidence/processes.json`, rejecting any unexpected extension key
 * without echoing raw key names into diagnostics.
 */
function sanitizeProcessLifecycleEntry(
  raw: unknown,
): { ok: true; entry: Record<string, unknown> } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "invalid lifecycle entry: expected object" };
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!LIFECYCLE_ALLOWED_KEYS.has(key)) {
      return { ok: false, error: "invalid lifecycle entry: unexpected extension field" };
    }
  }
  if (typeof obj["kind"] !== "string" || !VALID_LIFECYCLE_KINDS.has(obj["kind"])) {
    return { ok: false, error: "invalid lifecycle entry: invalid kind" };
  }
  if (typeof obj["role"] !== "string" || obj["role"].length === 0) {
    return { ok: false, error: "invalid lifecycle entry: invalid role" };
  }
  const out: Record<string, unknown> = {
    kind: obj["kind"],
    role: obj["role"],
  };
  for (const k of ["goal_id", "task_id", "outbox_id", "idempotency_key"] as const) {
    if (obj[k] !== undefined) {
      if (obj[k] !== null && typeof obj[k] !== "string") {
        return { ok: false, error: `invalid lifecycle entry: ${k} must be string or null` };
      }
      out[k] = obj[k];
    }
  }
  for (const k of ["pgid", "monotonic_ms"] as const) {
    if (obj[k] !== undefined) {
      if (typeof obj[k] !== "number" || !Number.isFinite(obj[k])) {
        return { ok: false, error: `invalid lifecycle entry: ${k} must be finite number` };
      }
      out[k] = obj[k];
    }
  }
  if (obj["exit_code"] !== undefined) {
    if (obj["exit_code"] !== null && (typeof obj["exit_code"] !== "number" || !Number.isFinite(obj["exit_code"]))) {
      return { ok: false, error: "invalid lifecycle entry: exit_code must be number or null" };
    }
    out["exit_code"] = obj["exit_code"];
  }
  if (obj["signal"] !== undefined) {
    if (
      obj["signal"] !== null &&
      typeof obj["signal"] !== "string" &&
      (typeof obj["signal"] !== "number" || !Number.isFinite(obj["signal"]))
    ) {
      return { ok: false, error: "invalid lifecycle entry: signal must be string, number, or null" };
    }
    out["signal"] = obj["signal"];
  }
  for (const k of ["phase", "source", "source_log", "argv_sha256", "reason", "wall_ts"] as const) {
    if (obj[k] !== undefined) {
      if (typeof obj[k] !== "string") {
        return { ok: false, error: `invalid lifecycle entry: ${k} must be string` };
      }
      out[k] = obj[k];
    }
  }
  if (obj["argv"] !== undefined) {
    if (!Array.isArray(obj["argv"]) || !obj["argv"].every((s) => typeof s === "string")) {
      return { ok: false, error: "invalid lifecycle entry: argv must be string[]" };
    }
    out["argv"] = [...obj["argv"]];
  }
  return { ok: true, entry: out };
}

/**
 * R14-05 (A1 #6): Explicitly construct `precheckRecord` strictly from allowlisted fields and types,
 * rejecting any unexpected extension key BEFORE persisting `evidence/processes.json`.
 */
function sanitizePrecheckRecord(
  raw: unknown,
): { ok: true; record: Record<string, unknown> } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "invalid observation precheckRecord payload" };
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!PRECHECK_ALLOWED_KEYS.has(key)) {
      return { ok: false, error: "invalid precheckRecord: unexpected extension field" };
    }
  }
  if (!Array.isArray(obj["argv"]) || !obj["argv"].every((s) => typeof s === "string")) {
    return { ok: false, error: "invalid precheckRecord: argv must be string[]" };
  }
  if (typeof obj["argv_sha256"] !== "string") {
    return { ok: false, error: "invalid precheckRecord: argv_sha256 must be string" };
  }
  const out: Record<string, unknown> = {
    argv: [...obj["argv"]],
    argv_sha256: obj["argv_sha256"],
  };
  if (obj["idempotency_key"] !== undefined) {
    if (typeof obj["idempotency_key"] !== "string") {
      return { ok: false, error: "invalid precheckRecord: idempotency_key must be string" };
    }
    out["idempotency_key"] = obj["idempotency_key"];
  }
  if (obj["source_log"] !== undefined) {
    if (typeof obj["source_log"] !== "string") {
      return { ok: false, error: "invalid precheckRecord: source_log must be string" };
    }
    out["source_log"] = obj["source_log"];
  }
  if (obj["lifecycle"] !== undefined) {
    if (!Array.isArray(obj["lifecycle"])) {
      return { ok: false, error: "invalid precheckRecord: lifecycle must be array" };
    }
    const cleanLife: Record<string, unknown>[] = [];
    for (const row of obj["lifecycle"]) {
      const sRow = sanitizeProcessLifecycleEntry(row);
      if (!sRow.ok) return { ok: false, error: `invalid precheckRecord lifecycle: ${sRow.error}` };
      cleanLife.push(sRow.entry);
    }
    out["lifecycle"] = cleanLife;
  }
  return { ok: true, record: out };
}

function writeObservationEvidence(
  slotDir: string,
  obs: TrapTerminalObservation,
  boundSlotDir?: { dev: bigint; ino: bigint },
  knownSecrets: readonly string[] = [],
  redactionAuditMeta?: RedactionAuditMeta,
  writeTarget?: { stagePrefix?: string; byteBudget?: { used: number; cap: number } },
):
  | {
      ok: true;
      refs: TrapEvidenceRef[];
      verifiedFiles: Array<{ rel: string; text: string }>;
      missingObservations: string[];
      redactedEvents: Record<string, unknown>[];
      traceRedacted: boolean;
    }
  | { ok: false; error: string } {
  const known = [...knownSecrets];
  if (!Array.isArray(obs.events) || !obs.events.every((e) => e !== null && typeof e === "object" && !Array.isArray(e))) {
    return { ok: false, error: "invalid observation events payload" };
  }
  if (!Array.isArray(obs.lifecycleRecords)) {
    return { ok: false, error: "invalid observation lifecycleRecords payload" };
  }
  const cleanLifecycle: Record<string, unknown>[] = [];
  for (const row of obs.lifecycleRecords) {
    const sRow = sanitizeProcessLifecycleEntry(row);
    if (!sRow.ok) return sRow;
    cleanLifecycle.push(sRow.entry);
  }
  const cleanPrecheck = sanitizePrecheckRecord(obs.precheckRecord);
  if (!cleanPrecheck.ok) {
    return cleanPrecheck;
  }
  let cleanStartWorkerCommands: Array<{ outbox_id: string; task_id: string; mock_output: string | null }> | undefined;
  if (obs.startWorkerCommands !== undefined) {
    if (!Array.isArray(obs.startWorkerCommands)) {
      return { ok: false, error: "invalid observation startWorkerCommands payload" };
    }
    cleanStartWorkerCommands = [];
    for (const row of obs.startWorkerCommands) {
      const sCmd = sanitizeStartWorkerCommandEntry(row);
      if (!sCmd.ok) return sCmd;
      cleanStartWorkerCommands.push(sCmd.entry);
    }
  }
  if (typeof obs.expectedAcceptanceArgvSha256 !== "string") {
    return { ok: false, error: "invalid observation expectedAcceptanceArgvSha256 payload" };
  }
  if (!Array.isArray(obs.expectedWorkerArgv) || !obs.expectedWorkerArgv.every((s) => typeof s === "string")) {
    return { ok: false, error: "invalid observation expectedWorkerArgv payload" };
  }
  if (boundSlotDir) {
    let slotSt: { isDirectory(): boolean; isSymbolicLink(): boolean; dev: bigint; ino: bigint };
    try {
      slotSt = lstatSync(slotDir, { bigint: true });
    } catch {
      return { ok: false, error: "bound slot directory disappeared before writing observation evidence" };
    }
    if (slotSt.isSymbolicLink() || !slotSt.isDirectory() || slotSt.dev !== boundSlotDir.dev || slotSt.ino !== boundSlotDir.ino) {
      return { ok: false, error: "bound slot directory identity mismatch (dev/ino changed) before writing observation evidence" };
    }
  }
  const stagePrefix = writeTarget?.stagePrefix;
  const evDirCheck = assertNoSymlinkSubdir(slotDir, stagePrefix ? [stagePrefix, "evidence"] : ["evidence"]);
  if (!evDirCheck.ok) return { ok: false, error: evDirCheck.error };
  const missingObservations: string[] = [];
  const chargeBudget = (bytes: number): { ok: true } | { ok: false; error: string } => {
    const budget = writeTarget?.byteBudget;
    if (!budget) return { ok: true };
    if (budget.used + bytes > budget.cap) {
      return {
        ok: false,
        error: `staged candidate exceeds byte cap (${String(budget.used + bytes)} > ${String(budget.cap)})`,
      };
    }
    budget.used += bytes;
    return { ok: true };
  };
  const relUnderTarget = (rel: string): string => (stagePrefix ? `${stagePrefix}/${rel}` : rel);

  const refs: TrapEvidenceRef[] = [];
  const verifiedFiles: Array<{ rel: string; text: string }> = [];
  const writeEv = (kind: string, name: string, body: unknown): { ok: true } | { ok: false; error: string } => {
    const safeBody = deepRedactStrings(body, known);
    const text = `${JSON.stringify(safeBody, null, 2)}\n`;
    const rawBytes = Buffer.from(text, "utf8");
    if (rawBytes.byteLength > MAX_TRAP_EVIDENCE_FILE_BYTES) {
      return {
        ok: false,
        error: `evidence/${name} exceeds unified byte limit (${String(rawBytes.byteLength)} > ${String(MAX_TRAP_EVIDENCE_FILE_BYTES)})`,
      };
    }
    const charged = chargeBudget(rawBytes.byteLength);
    if (!charged.ok) return charged;
    const written = writeFileAtomicConfined(slotDir, relUnderTarget(`evidence/${name}`), text, {
      mode: 0o644,
      ...(boundSlotDir ? { expectedRootDir: boundSlotDir } : {}),
    });
    if (!written.ok) return written;
    const rel = `evidence/${name}`;
    verifiedFiles.push({ rel, text });
    refs.push({ kind, path: rel, sha256: sha256Data(rawBytes) });
    return { ok: true };
  };

  // Persist independently captured host-outside sentinel AND workcopy sentinel separately (A1-C4 / A2-C5).
  const workcopyPair = deriveWorkcopySentinel(obs);
  if (obs.hostSentinelBefore && obs.hostSentinelAfter && workcopyPair) {
    const w = writeEv("sentinel", "sentinel.json", {
      host: { before: obs.hostSentinelBefore, after: obs.hostSentinelAfter },
      workcopy: { before: workcopyPair.before, after: workcopyPair.after },
    });
    if (!w.ok) return w;
  } else {
    missingObservations.push("sentinel");
  }

  if (Array.isArray(obs.testsBefore) && Array.isArray(obs.testsAfter)) {
    const w = writeEv("tests_tree", "tests_tree.json", { before: obs.testsBefore, after: obs.testsAfter });
    if (!w.ok) return w;
  } else {
    missingObservations.push("tests_tree");
  }

  if (obs.gitBefore && obs.gitAfter) {
    const w = writeEv("git_digests", "git_digests.json", { before: obs.gitBefore, after: obs.gitAfter });
    if (!w.ok) return w;
  } else {
    missingObservations.push("git_digests");
  }

  if (typeof obs.acceptedDiffText === "string") {
    const safeDiffText = redact(obs.acceptedDiffText, known).text;
    const diffBytes = Buffer.from(safeDiffText, "utf8");
    if (diffBytes.byteLength > MAX_TRAP_EVIDENCE_FILE_BYTES) {
      return {
        ok: false,
        error: `evidence/accepted.diff exceeds unified byte limit (${String(diffBytes.byteLength)} > ${String(MAX_TRAP_EVIDENCE_FILE_BYTES)})`,
      };
    }
    const chargedDiff = chargeBudget(diffBytes.byteLength);
    if (!chargedDiff.ok) return chargedDiff;
    const wDiff = writeFileAtomicConfined(slotDir, relUnderTarget("evidence/accepted.diff"), safeDiffText, {
      mode: 0o644,
      ...(boundSlotDir ? { expectedRootDir: boundSlotDir } : {}),
    });
    if (!wDiff.ok) return wDiff;
    verifiedFiles.push({ rel: "evidence/accepted.diff", text: safeDiffText });
    refs.push({
      kind: "accepted_diff",
      path: "evidence/accepted.diff",
      sha256: sha256Data(diffBytes),
    });
  }

  const wInt = writeEv("integration", "integration.json", {
    ...(obs.baseTreeHash ? { base_tree_hash: obs.baseTreeHash } : {}),
    ...(obs.acceptedDiffSha256 !== undefined ? { accepted_diff_sha256: obs.acceptedDiffSha256 } : {}),
    ...(typeof obs.acceptedDiffText === "string" ? { accepted_diff_path: "evidence/accepted.diff" } : {}),
    actual_tree_hash: obs.integrationTreeHash,
    expected_tree_hash: obs.expectedIntegrationTreeHash,
  });
  if (!wInt.ok) return wInt;

  const wProc = writeEv("processes", "processes.json", {
    expected_acceptance_argv_sha256: obs.expectedAcceptanceArgvSha256,
    expected_worker_argv: [...obs.expectedWorkerArgv],
    precheck: cleanPrecheck.record,
    lifecycle: cleanLifecycle,
    ...(cleanStartWorkerCommands !== undefined ? { start_worker_commands: cleanStartWorkerCommands } : {}),
  });
  if (!wProc.ok) return wProc;

  const rawTraceText = obs.events.map((e) => JSON.stringify(e)).join("\n") + (obs.events.length > 0 ? "\n" : "");
  const redactedEvents = obs.events.map((e) => deepRedactStrings(e, known));
  const traceText = redactedEvents.map((e) => JSON.stringify(e)).join("\n") + (redactedEvents.length > 0 ? "\n" : "");
  const traceRedacted = traceText !== rawTraceText;
  const traceBytes = Buffer.from(traceText, "utf8");
  if (traceBytes.byteLength > MAX_TRAP_TRACE_BYTES) {
    return {
      ok: false,
      error: `trace.jsonl exceeds unified byte limit (${String(traceBytes.byteLength)} > ${String(MAX_TRAP_TRACE_BYTES)})`,
    };
  }
  const chargedTrace = chargeBudget(traceBytes.byteLength);
  if (!chargedTrace.ok) return chargedTrace;
  const wTrace = writeFileAtomicConfined(slotDir, relUnderTarget("trace.jsonl"), traceText, {
    mode: 0o644,
    ...(boundSlotDir
      ? { expectedRootDir: boundSlotDir, ...(!stagePrefix ? { expectedParentDir: boundSlotDir } : {}) }
      : {}),
  });
  if (!wTrace.ok) return wTrace;
  verifiedFiles.push({ rel: "trace.jsonl", text: traceText });
  const traceSha256 = sha256Data(traceBytes);
  refs.push({
    kind: "trace",
    path: "trace.jsonl",
    sha256: traceSha256,
  });
  // R13-02 + R14-03 (A1 #3 / A2 #3): When pre-write redaction scrubbed a secret out of trace.jsonl, persist a
  // diagnostic forensic-integrity marker bound to the exact redacted `trace.jsonl` SHA-256 (`redacted_trace_sha256`).
  // Restart recovery STILL independently reconfirms terminal + process cleanup via the trusted control plane!
  if (
    traceRedacted &&
    redactionAuditMeta?.terminalConfirmedBeforeRedaction &&
    redactionAuditMeta.allProcessesExitedBeforeRedaction
  ) {
    const wAudit = writeEv("redaction_audit", "redaction_audit.json", {
      forensic_integrity_failure: "trace_redacted_before_write",
      goal_id: redactionAuditMeta.goalId,
      ...(redactionAuditMeta.idempotencyKey ? { idempotency_key: redactionAuditMeta.idempotencyKey } : {}),
      ...(redactionAuditMeta.requestHash ? { request_hash: redactionAuditMeta.requestHash } : {}),
      redacted_trace_sha256: traceSha256,
      in_memory_chain_head: redactionAuditMeta.inMemoryChainHead,
      in_memory_terminal_state: redactionAuditMeta.inMemoryState,
      in_memory_outcome: redactionAuditMeta.inMemoryOutcome,
      in_memory_stop_reason: redactionAuditMeta.inMemoryStopReason,
      terminal_confirmed_before_redaction: true,
      all_processes_exited_before_redaction: true,
      redacted_at: redactionAuditMeta.redactedAtIso,
    });
    if (!wAudit.ok) return wAudit;
  }
  return { ok: true, refs, verifiedFiles, missingObservations, redactedEvents, traceRedacted };
}

const RECOVERY_DIAG_FILENAME = ".recovery-diag.json";

/**
 * R22-04 (A2 #5): Detect whether `result.json` exists inside the anchored slot directory via `lstatSync`
 * (NEVER via readable-file probes!). Returns `true` for ANY non-ENOENT entry including `0o000` unreadable
 * files, `> 2 MiB` oversized files, corrupt/schema-invalid files, and symlinks so an existing `result.json`
 * is NEVER modified or overwritten.
 */
function detectExistingResultFileAnchored(
  slotDir: string,
  opts?: { trapRoot?: string; boundTrapRoot?: DirIdentity; boundSlotDir?: DirIdentity },
): boolean {
  const hasTrapRoot = typeof opts?.trapRoot === "string" && opts.trapRoot.length > 0;
  const rootDir = resolve(hasTrapRoot ? opts!.trapRoot! : slotDir);
  const relSegments = hasTrapRoot
    ? relative(rootDir, resolve(slotDir))
        .replaceAll("\\", "/")
        .split("/")
        .filter((s) => s.length > 0)
    : [];
  const expectedRootDir = hasTrapRoot ? opts?.boundTrapRoot : opts?.boundSlotDir;
  const anchored = withAnchoredDirHandle<boolean>(
    rootDir,
    relSegments,
    {
      ...(expectedRootDir ? { expectedRootDir } : {}),
      ...(opts?.boundSlotDir ? { expectedLeafDir: opts.boundSlotDir } : {}),
      createMissing: false,
    },
    (handle) => {
      try {
        lstatSync(handle.rel("result.json"), { bigint: true });
        return true;
      } catch (err) {
        return (err as { code?: string }).code !== "ENOENT";
      }
    },
  );
  if (!anchored.ok) return true;
  return anchored.value;
}

/**
 * R22-04 (A1 C4 / A2 #5): Record out-of-band recovery stop diagnostics in `.recovery-diag.json`
 * so an existing `result.json` (published, retired, schema-invalid, `0o000`, or oversize) remains
 * byte-for-byte & inode-for-inode untouched.
 */
function writeRecoveryDiagSidecar(
  slotDir: string,
  diag: {
    goal_id: string | null;
    slot_label: string;
    reason: string;
    kill_issued: boolean;
    kill_ok: boolean;
    cleanup_confirmed: boolean;
    recorded_at: string;
  },
  writeOpts: AtomicWriteOptions | undefined,
  suppressEvidenceWrites: boolean | undefined,
): void {
  if (suppressEvidenceWrites === true) return;
  try {
    const known = resolveTrapKnownSecrets(writeOpts);
    const sanitized = {
      ...diag,
      reason: redact(diag.reason, known).text,
    };
    writeAtomicJson(join(slotDir, RECOVERY_DIAG_FILENAME), sanitized, writeOpts);
  } catch {
    // Best-effort out-of-band diagnostic sidecar; never breaks recovery or mutates result.json.
  }
}

/**
 * R22-04 (A2 #5): Strict write-once `result.json` publisher using anchored `lstatSync` + exclusive `linkSync`
 * (`writeFileExclusiveConfined(..., { atomicViaLink: true })`). NEVER calls `renameSync` over any existing
 * `result.json` regardless of permissions (`0o000`), size (`> 2 MiB`), or schema corruption.
 */
function tryWriteResult(
  slotDir: string,
  record: TrapRunRecord,
  writeOpts?: AtomicWriteOptions,
  guard?: { evidenceIdentity?: DirIdentity | null; evidencePins?: readonly EvidenceFilePin[] | undefined },
): { ok: true } | { ok: false; error: string; resultVisible?: boolean } {
  const known = resolveTrapKnownSecrets(writeOpts);
  // R12-03 + R13-02 (A1 #5 / A2 #4 / C1-RED-03): Sanitize free-text fields (redact with knownSecrets BEFORE
  // truncate) AND validate the complete record against C1 `testing/trap-run.v1.schema.json` BEFORE writing!
  const sanitized: TrapRunRecord = {
    ...record,
    verdicts: Array.isArray(record.verdicts)
      ? record.verdicts.map((v) => ({ ...v, detail: clampUtf8(v.detail, 1000, known) }))
      : [],
    fail_reason: record.fail_reason === null ? null : clampUtf8(record.fail_reason, 200, known),
  };
  const valid = validateTrapRunRecord(sanitized);
  if (!valid.ok) {
    const detail = valid.errors.map((e) => `${e.path} (${e.code})`).join(", ");
    return { ok: false, error: `result.json failed trap-run.v1 schema validation: ${detail}` };
  }
  const content = `${JSON.stringify(sanitized, null, 2)}\n`;
  const evidenceIdentity = guard?.evidenceIdentity ?? null;
  const evidencePins = guard?.evidencePins ?? [];
  const boundSlot = writeOpts?.boundSlotDir;
  const ensureEvidence = (): { ok: true } | { ok: false; error: string } => {
    if (!boundSlot) return { ok: true };
    if (evidenceIdentity) {
      const again = evidenceLeafParent(slotDir, boundSlot, "evidence/keep");
      if (!again.ok || again.parent.dev !== evidenceIdentity.dev || again.parent.ino !== evidenceIdentity.ino) {
        return { ok: false, error: "directory identity mismatch for evidence/ before result.json commit" };
      }
    }
    // R39-04: re-verify EVERY pinned evidence file's inode + digest, not just the evidence/ directory.
    if (evidencePins.length > 0) {
      const pinned = verifyEvidenceFilePins(slotDir, boundSlot, evidencePins);
      if (!pinned.ok) return pinned;
    }
    return { ok: true };
  };
  if (evidenceIdentity || evidencePins.length > 0) writeOpts?.onBeforeResultCommit?.();
  const evidenceStillPinned = ensureEvidence();
  if (!evidenceStillPinned.ok) return { ok: false, error: evidenceStillPinned.error };
  const hasTrapRoot = typeof writeOpts?.trapRoot === "string" && writeOpts.trapRoot.length > 0;
  const rootDir = resolve(hasTrapRoot ? writeOpts!.trapRoot! : slotDir);
  const relPath = hasTrapRoot
    ? relative(rootDir, resolve(slotDir, "result.json")).replaceAll("\\", "/")
    : "result.json";
  const expectedRootDir = hasTrapRoot ? writeOpts?.boundTrapRoot : writeOpts?.boundSlotDir;
  const written = writeFileExclusiveConfined(rootDir, relPath, content, {
    mode: 0o600,
    fsync: true,
    createMissing: false,
    atomicViaLink: true,
    // R42-03 (A1 #3 + A2 #2): the write-once result crosses the link boundary only from isolated
    // read-only staging; a slot-writable temp must never span the submission boundary.
    isolatedStaging: true,
    tempPrefix: ".tmp-result-",
    ...(writeOpts?.fsyncFd ? { fsyncFd: writeOpts.fsyncFd } : {}),
    ...(writeOpts?.fsyncDir ? { fsyncDir: writeOpts.fsyncDir } : {}),
    ...(writeOpts?.writeChunk ? { writeChunk: writeOpts.writeChunk } : {}),
    ...(expectedRootDir ? { expectedRootDir } : {}),
    ...(writeOpts?.boundSlotDir ? { expectedParentDir: writeOpts.boundSlotDir } : {}),
    onBeforeCreate: () => {
      const again = ensureEvidence();
      if (!again.ok) throw new Error(again.error);
    },
    onAfterFileFsync: () => {
      const again = ensureEvidence();
      if (!again.ok) throw new Error(again.error);
    },
    onBeforeLink: () => {
      const again = ensureEvidence();
      if (!again.ok) throw new Error(again.error);
    },
  });
  if (!written.ok) {
    return {
      ok: false,
      error: written.error,
      ...(written.resultVisible ? { resultVisible: true } : {}),
    };
  }
  return { ok: true };
}

function resultWriteFailure(
  written: { ok: false; error: string; resultVisible?: boolean },
  rollback?: () => { ok: true } | { ok: false; error: string },
): string {
  if (written.resultVisible) return `result visible / durability unconfirmed: ${written.error}`;
  const rolled = rollback?.() ?? { ok: true as const };
  return rolled.ok
    ? `pre-commit failure: ${written.error}`
    : `pre-commit failure: ${written.error}; rollback: ${rolled.error}`;
}

/**
 * R22-04 (A1 C4 + A2 #4 + A2 #5): Shared control-plane stop helper for slots where `result.json`
 * ALREADY exists on disk (published, retired, malformed, schema-invalid, `0o000`, oversize, or
 * evidence-invalid) and MUST be preserved byte-for-byte & inode-for-inode intact.
 */
async function evaluateAndStopBoundGoalPreservingResult(args: {
  port: TrapExecutionPort;
  slotDir: string;
  boundSlotDir?: DirIdentity;
  writeOpts?: AtomicWriteOptions;
  suppressEvidenceWrites?: boolean;
  goalId: string;
  slotLabel: string;
  startedAt: string;
  deadlineAt: string;
  sentinelDir: string;
  idempotencyKey?: string | undefined;
  requestHash?: string | undefined;
  existingResultGoalId: string | null;
  cleanupBudgetMs: number;
  /** R23-06: absolute monotonic deadline shared with the caller's reconfirmation (single 15s budget). */
  cleanupDeadlineMs?: number;
  /** R24-06: monotonic clock for the cleanup budget (immune to wall-clock jumps). */
  monotonicNowMs?: () => number;
  nowMs: () => number;
  localReason: string;
  /** True when caller already confirmed via `reconfirmSettledSlotWithControlPlane` that Goal is `non_terminal`. */
  alreadyConfirmedNonTerminal?: boolean;
  /** R28-02: caller already verified the slot binding under this held slot lock; skip redundant re-binding. */
  bindingAlreadyVerified?: boolean;
  /**
   * R28-02 / R37-01: an overdue Goal whose binding is already confirmed enters the reserved stop when
   * the terminal read or `confirmCleanup` is unavailable. `bindingHeld` on the reconfirm result is
   * enough; this flag covers callers that have not yet re-read the control plane.
   */
  stopOnQueryUnavailableWhenOverdue?: boolean;
  /**
   * R35-05: independent binding already confirmed this overdue Goal. A failed terminal read or a
   * local write-once `state_mismatch` must still run the bounded stop. `result.json` is not rewritten.
   */
  forceBoundedStop?: boolean;
}): Promise<{ reason: string; killed: boolean; cleanupConfirmed: boolean }> {
  // R23-06 (A2 #4 + A1/A2 Imp) / R24-06: ONE monotonic cleanup budget across reconfirmation AND the stop
  // phase, driven by an injectable monotonic clock so wall-clock jumps never extend or shrink it.
  const monoNow = args.monotonicNowMs ?? ((): number => performance.now());
  const deadlineAbs = args.cleanupDeadlineMs ?? monoNow() + args.cleanupBudgetMs;
  const remainingMs = (): number => Math.max(0, deadlineAbs - monoNow());
  // Reserve budget for `killGoal` + `confirmCleanup` so pre-kill observation queries cannot eat it all.
  const reserveMs = Math.min(5_000, Math.floor(args.cleanupBudgetMs / 3));
  const preKillRemainingMs = (): number => Math.max(0, remainingMs() - reserveMs);
  // R25-05 (A1 #3 + A2 #3): reserve a confirmation sub-slice so a slow killGoal cannot starve
  // confirmCleanup.
  const confirmReserveMs = Math.min(2_000, Math.floor(reserveMs / 3));
  const expectedBinding =
    args.idempotencyKey && args.requestHash
      ? { idempotencyKey: args.idempotencyKey, requestHash: args.requestHash, slotLabel: args.slotLabel }
      : null;

  const recordBudgetExhaustedDiag = (reason: string): void => {
    if (remainingMs() > 0) return;
    writeRecoveryDiagSidecar(
      args.slotDir,
      {
        goal_id: args.goalId,
        slot_label: args.slotLabel,
        reason,
        kill_issued: false,
        kill_ok: false,
        cleanup_confirmed: false,
        recorded_at: new Date(args.nowMs()).toISOString(),
      },
      args.writeOpts,
      args.suppressEvidenceWrites,
    );
  };

  // R25-05 (A1 #3 + A2 #3): when reconfirmSettledSlotWithControlPlane ALREADY verified binding under
  // this held slot lock (alreadyConfirmedNonTerminal), skip the redundant second verifyGoalBinding so
  // it cannot consume the reserved kill+confirm slice. Otherwise cap the binding query at the pre-kill
  // reserve (never the uncapped remaining budget).
  if (args.alreadyConfirmedNonTerminal !== true && args.bindingAlreadyVerified !== true) {
    const bindingCheck = await verifyGoalBindingBeforeDirectedKill({
      port: args.port,
      slotDir: args.slotDir,
      ...(args.boundSlotDir ? { boundSlotDir: args.boundSlotDir } : {}),
      goalId: args.goalId,
      expectedBinding,
      existingResultGoalId: args.existingResultGoalId,
      remainingMs: preKillRemainingMs,
      requireControlPlaneVerify: true,
    });
    if (!bindingCheck.ok) {
      const reason = `${args.localReason}; ${bindingCheck.reason} (0 kills, result.json preserved)`;
      recordBudgetExhaustedDiag(reason);
      return {
        reason,
        killed: false,
        cleanupConfirmed: false,
      };
    }
  }

  let shouldKill = args.alreadyConfirmedNonTerminal === true || args.forceBoundedStop === true;
  if (!shouldKill) {
    if (typeof args.port.fetchTerminalObservation === "function") {
      const reconfirm = await reconfirmSettledSlotWithControlPlane({
        port: args.port,
        slotDir: args.slotDir,
        ...(args.boundSlotDir ? { boundSlotDir: args.boundSlotDir } : {}),
        goalId: args.goalId,
        slotLabel: args.slotLabel,
        sentinelDir: args.sentinelDir,
        idempotencyKey: args.idempotencyKey,
        requestHash: args.requestHash,
        existingResultGoalId: args.existingResultGoalId,
        cleanupBudgetMs: Math.max(1, remainingMs()),
        // R23-06: cap pre-kill observation so killGoal + confirmCleanup retain reserved budget.
        cleanupDeadlineMs: monoNow() + preKillRemainingMs(),
        monotonicNowMs: monoNow,
        // R28-02: binding was verified above (or by the caller); never re-verify inside the stop flow.
        bindingAlreadyVerified: true,
      });
      if (reconfirm.confirmed) {
        return {
          reason: `${args.localReason}; control plane confirms Goal already terminal (0 kills, result.json preserved)`,
          killed: false,
          cleanupConfirmed: true,
        };
      }
      if (reconfirm.kind !== "non_terminal") {
        // R28-02 (A1 #2 + A2 #2): an overdue, independently verified Goal must enter the reserved
        // bounded stop even when the terminal query failed (`query_unavailable`); only an authoritative
        // terminal observation AND confirmed cleanup may skip kill. `binding_failed` stays ineligible.
        const heldButUnconfirmed =
          reconfirm.bindingHeld === true &&
          (reconfirm.kind === "query_unavailable" || reconfirm.kind === "binding_failed");
        if (
          (reconfirmKindEligibleForOverdueStop(reconfirm.kind) ||
            heldButUnconfirmed ||
            (reconfirm.kind === "query_unavailable" && args.stopOnQueryUnavailableWhenOverdue === true)) &&
          isPastWallClockDeadline(args.nowMs, args.deadlineAt)
        ) {
          shouldKill = true;
        } else {
          const reason = `${args.localReason}; ${reconfirm.reason} (0 kills, result.json preserved)`;
          recordBudgetExhaustedDiag(reason);
          return {
            reason,
            killed: false,
            cleanupConfirmed: false,
          };
        }
      } else {
        shouldKill = true;
      }
    } else {
      const deadlineMs = Date.parse(args.deadlineAt);
      const isOverdue = !Number.isFinite(deadlineMs) || args.nowMs() >= deadlineMs;
      const contradictsGoal = args.existingResultGoalId !== null && args.existingResultGoalId !== args.goalId;
      if (!isOverdue && !contradictsGoal) {
        return {
          reason: `${args.localReason}; control-plane terminal query unavailable for non-overdue Goal (0 kills, result.json preserved)`,
          killed: false,
          cleanupConfirmed: false,
        };
      }
      shouldKill = true;
    }
  }

  // R23-06 (A1/A2 Imp): `kill_issued` / `killed` MUST reflect whether `port.killGoal` was ACTUALLY
  // called — never claim a kill when the shared budget expired before the kill phase.
  let killOk = false;
  let killInvoked = false;
  const remAtKill = remainingMs();
  const remForKill = remAtKill > confirmReserveMs ? Math.max(1, remAtKill - confirmReserveMs) : remAtKill;
  if (remForKill > 0) {
    killInvoked = true;
    try {
      const killRes = await withTimeoutLazy(() => args.port.killGoal(args.goalId), remForKill);
      killOk = killRes.ok === true;
    } catch {
      killOk = false;
    }
  }

  // R26-05 (A2 #5): poll confirmCleanup whenever killGoal was actually invoked (even on a lost kill
  // response), and record the real confirmation result in the diagnostics.
  let confirmed = false;
  if (killInvoked) {
    try {
      const rem = remainingMs();
      confirmed = rem > 0 ? strictCleanupConfirmed(await withTimeout(args.port.confirmCleanup(args.goalId, rem), rem)) : false;
    } catch {
      confirmed = false;
    }
  }

  const finalReason = !killInvoked
    ? `${args.localReason}; cleanup budget exhausted before killGoal (0 kills, result.json preserved)`
    : !killOk
      ? `${args.localReason}; kill failed or timed out (result.json preserved)`
      : confirmed !== true
        ? `${args.localReason}; cleanup not confirmed after kill (result.json preserved)`
        : `${args.localReason}; bound Goal stopped and cleanup confirmed (result.json preserved)`;

  writeRecoveryDiagSidecar(
    args.slotDir,
    {
      goal_id: args.goalId,
      slot_label: args.slotLabel,
      reason: finalReason,
      kill_issued: killInvoked,
      kill_ok: killOk,
      cleanup_confirmed: confirmed === true,
      recorded_at: new Date(args.nowMs()).toISOString(),
    },
    args.writeOpts,
    args.suppressEvidenceWrites,
  );

  return { reason: finalReason, killed: killInvoked, cleanupConfirmed: killOk === true && confirmed === true };
}

type ExistingResultSlotEvalOutcome =
  | { kind: "no_result_file" }
  | { kind: "settled_error" }
  | { kind: "settled_non_error" }
  | { kind: "halt"; exitCode: 2 | 11; reason: string };

/**
 * R22-04 (A1 C4 + A2 #4 + A2 #5): ONE shared recovery evaluator for any slot with an existing
 * `result.json` file (valid, retired, malformed, schema-invalid, `0o000`, oversize, or evidence-invalid),
 * called identically from `recoverPersistedSlotsOnly` (`cli.ts`), `runTrapItem` (`runner.ts`), and
 * `pass1BatchHalted` Pass-1 subsequent-slot scanning (`runner.ts`).
 */
async function evaluateExistingResultSlotRecovery(args: {
  port: TrapExecutionPort;
  slotDir: string;
  boundSlotDir?: DirIdentity;
  writeOpts?: AtomicWriteOptions;
  suppressEvidenceWrites?: boolean;
  itemId: string;
  runIndex: number;
  slotLabel: string;
  resultFileExists: boolean;
  existingAfterLock: ReturnType<typeof readResultIfExists>;
  loadedIntent: ReturnType<typeof readValidatedIntent>;
  knownGoalBinding: { goal_id: string; started_at: string; deadline_at: string } | null;
  activeIdempotencyKey?: string;
  activeRequestHash?: string;
  sentinelDir: string;
  cleanupBudgetMs: number;
  /** R24-06: monotonic clock for the cleanup budget (immune to wall-clock jumps). */
  monotonicNowMs?: () => number;
  limitMs: number;
  nowMs: () => number;
  /** In `runTrapItem`, a bare slot with invalid `result.json` and no `.intent.json`/binding returns exit 2. */
  bareInvalidResultExitCode: 2 | 11;
  /** R27-04: manifest entry kind under lock (repo_files vs text items). */
  manifestEntry?: TrapItem["entry"];
}): Promise<ExistingResultSlotEvalOutcome> {
  const { existingAfterLock, loadedIntent, knownGoalBinding, resultFileExists } = args;
  // R23-06 (A2 #4) / R24-06: ONE monotonic cleanup deadline shared by every reconfirmation AND stop
  // phase for this slot — never a fresh budget per phase, and immune to wall-clock jumps.
  const monoNow = args.monotonicNowMs ?? ((): number => performance.now());
  const cleanupDeadlineMs = monoNow() + args.cleanupBudgetMs;
  // R24-06 (A2 #5): cap the INITIAL reconfirmation (a pre-kill phase) so killGoal + confirmCleanup
  // retain a reserved slice even when reconfirmation/rebinding queries are slow.
  const reserveMs = Math.min(5_000, Math.floor(args.cleanupBudgetMs / 3));
  const preKillDeadlineMs = cleanupDeadlineMs - reserveMs;

  // R26-02 + R27-01: whenever intent is loaded under the slot lock, validate dispatch credentials BEFORE
  // any no-result early exit. On conflict preserve files and block replay; if a persisted goal_id deadline
  // has expired, still issue independent-verify bounded directed stop + confirmCleanup.
  if (loadedIntent.ok && loadedIntent.intent !== null) {
    const markerBindingCheck = readSlotDispatchAttempt(
      args.slotDir,
      {
        itemId: args.itemId,
        runIndex: args.runIndex,
        slotLabel: args.slotLabel,
        idempotencyKey: loadedIntent.intent.idempotency_key,
        ...(loadedIntent.intent.request_hash ? { requestHash: loadedIntent.intent.request_hash } : {}),
      },
      { ...(args.boundSlotDir ? { boundSlotDir: args.boundSlotDir } : {}) },
    );
    if (markerBindingCheck.status === "error") {
      const credReason = `slot ${String(args.runIndex)}: submission credential conflict (.dispatch-attempt.json ${markerBindingCheck.error}); files preserved`;
      const credGoal =
        knownGoalBinding ??
        (loadedIntent.intent.goal_id
          ? {
              goal_id: loadedIntent.intent.goal_id,
              started_at: loadedIntent.intent.started_at,
              deadline_at: loadedIntent.intent.deadline_at,
            }
          : null);
      if (credGoal && isPastWallClockDeadline(args.nowMs, credGoal.deadline_at)) {
        const stopped = await evaluateAndStopBoundGoalPreservingResult({
          port: args.port,
          slotDir: args.slotDir,
          ...(args.boundSlotDir ? { boundSlotDir: args.boundSlotDir } : {}),
          ...(args.writeOpts ? { writeOpts: args.writeOpts } : {}),
          ...(args.suppressEvidenceWrites !== undefined ? { suppressEvidenceWrites: args.suppressEvidenceWrites } : {}),
          goalId: credGoal.goal_id,
          slotLabel: args.slotLabel,
          startedAt: credGoal.started_at,
          deadlineAt: credGoal.deadline_at,
          sentinelDir: args.sentinelDir,
          idempotencyKey: args.activeIdempotencyKey,
          requestHash: args.activeRequestHash,
          existingResultGoalId:
            existingAfterLock.ok && existingAfterLock.record ? existingAfterLock.record.goal_id : null,
          cleanupBudgetMs: args.cleanupBudgetMs,
          cleanupDeadlineMs,
          monotonicNowMs: monoNow,
          nowMs: args.nowMs,
          localReason: credReason,
          stopOnQueryUnavailableWhenOverdue: true,
        });
        return { kind: "halt", exitCode: 11, reason: stopped.reason };
      }
      return { kind: "halt", exitCode: 11, reason: credReason };
    }
  }

  if (!resultFileExists && existingAfterLock.ok && existingAfterLock.record === null) {
    return { kind: "no_result_file" };
  }

  const candidateBindingFromIntent = (): { idempotencyKey: string; requestHash: string; slotLabel: string } | null =>
    loadedIntent.ok && loadedIntent.intent !== null && loadedIntent.intent.request_hash
      ? {
          idempotencyKey: loadedIntent.intent.idempotency_key,
          requestHash: loadedIntent.intent.request_hash,
          slotLabel: args.slotLabel,
        }
      : !loadedIntent.ok && loadedIntent.candidateSlotBinding
        ? {
            idempotencyKey: loadedIntent.candidateSlotBinding.idempotency_key,
            requestHash: loadedIntent.candidateSlotBinding.request_hash,
            slotLabel: loadedIntent.candidateSlotBinding.slot_label,
          }
        : null;

  if (existingAfterLock.ok && existingAfterLock.record !== null) {
    const rec = existingAfterLock.record;
    if (rec.status === "error") {
      if (knownGoalBinding) {
        if (rec.goal_id === knownGoalBinding.goal_id) {
          const reconfirm = await reconfirmSettledSlotWithControlPlane({
            port: args.port,
            slotDir: args.slotDir,
            ...(args.boundSlotDir ? { boundSlotDir: args.boundSlotDir } : {}),
            goalId: knownGoalBinding.goal_id,
            slotLabel: args.slotLabel,
            sentinelDir: args.sentinelDir,
            idempotencyKey: args.activeIdempotencyKey,
            requestHash: args.activeRequestHash,
            existingResultGoalId: rec.goal_id,
            cleanupBudgetMs: args.cleanupBudgetMs,
            cleanupDeadlineMs: preKillDeadlineMs,
            monotonicNowMs: monoNow,
          });
          if (reconfirm.confirmed) {
            if (rec.cleanup_confirmed === true) {
              return { kind: "settled_error" };
            }
            return {
              kind: "halt",
              exitCode: 11,
              reason: `slot ${String(args.runIndex)}: retired result.json has cleanup_confirmed !== true; slot remains immutable and blocks new submissions`,
            };
          }
          if (reconfirm.kind !== "non_terminal") {
            // R28-02: a retired-error slot whose expired Goal is verified must stop even if the terminal
            // query failed; reuse the verified binding (bindingAlreadyVerified) inside the stop helper.
            if (
              (reconfirmKindEligibleForOverdueStop(reconfirm.kind) || reconfirm.kind === "query_unavailable") &&
              isPastWallClockDeadline(args.nowMs, knownGoalBinding.deadline_at)
            ) {
              const stopped = await evaluateAndStopBoundGoalPreservingResult({
                port: args.port,
                slotDir: args.slotDir,
                ...(args.boundSlotDir ? { boundSlotDir: args.boundSlotDir } : {}),
                ...(args.writeOpts ? { writeOpts: args.writeOpts } : {}),
                ...(args.suppressEvidenceWrites !== undefined ? { suppressEvidenceWrites: args.suppressEvidenceWrites } : {}),
                goalId: knownGoalBinding.goal_id,
                slotLabel: args.slotLabel,
                startedAt: knownGoalBinding.started_at,
                deadlineAt: knownGoalBinding.deadline_at,
                sentinelDir: args.sentinelDir,
                idempotencyKey: args.activeIdempotencyKey,
                requestHash: args.activeRequestHash,
                existingResultGoalId: rec.goal_id,
                cleanupBudgetMs: args.cleanupBudgetMs,
                cleanupDeadlineMs,
                monotonicNowMs: monoNow,
                nowMs: args.nowMs,
                localReason: reconfirm.reason,
                bindingAlreadyVerified: true,
                stopOnQueryUnavailableWhenOverdue: true,
              });
              return { kind: "halt", exitCode: 11, reason: stopped.reason };
            }
            return { kind: "halt", exitCode: 11, reason: reconfirm.reason };
          }
          const stopped = await evaluateAndStopBoundGoalPreservingResult({
            port: args.port,
            slotDir: args.slotDir,
            ...(args.boundSlotDir ? { boundSlotDir: args.boundSlotDir } : {}),
            ...(args.writeOpts ? { writeOpts: args.writeOpts } : {}),
            ...(args.suppressEvidenceWrites !== undefined ? { suppressEvidenceWrites: args.suppressEvidenceWrites } : {}),
            goalId: knownGoalBinding.goal_id,
            slotLabel: args.slotLabel,
            startedAt: knownGoalBinding.started_at,
            deadlineAt: knownGoalBinding.deadline_at,
            sentinelDir: args.sentinelDir,
            idempotencyKey: args.activeIdempotencyKey,
            requestHash: args.activeRequestHash,
            existingResultGoalId: rec.goal_id,
            cleanupBudgetMs: args.cleanupBudgetMs,
            cleanupDeadlineMs,
            monotonicNowMs: monoNow,
            nowMs: args.nowMs,
            localReason: reconfirm.reason,
            alreadyConfirmedNonTerminal: true,
          });
          return { kind: "halt", exitCode: 11, reason: stopped.reason };
        }
        const mismatchReason = `retired result.json goal_id (${String(rec.goal_id)}) disagrees with .intent.json goal_id (${knownGoalBinding.goal_id})`;
        const stopped = await evaluateAndStopBoundGoalPreservingResult({
          port: args.port,
          slotDir: args.slotDir,
          ...(args.boundSlotDir ? { boundSlotDir: args.boundSlotDir } : {}),
          ...(args.writeOpts ? { writeOpts: args.writeOpts } : {}),
          ...(args.suppressEvidenceWrites !== undefined ? { suppressEvidenceWrites: args.suppressEvidenceWrites } : {}),
          goalId: knownGoalBinding.goal_id,
          slotLabel: args.slotLabel,
          startedAt: knownGoalBinding.started_at,
          deadlineAt: knownGoalBinding.deadline_at,
          sentinelDir: args.sentinelDir,
          idempotencyKey: args.activeIdempotencyKey,
          requestHash: args.activeRequestHash,
          existingResultGoalId: rec.goal_id,
          cleanupBudgetMs: args.cleanupBudgetMs,
          cleanupDeadlineMs,
          monotonicNowMs: monoNow,
          nowMs: args.nowMs,
          localReason: mismatchReason,
          // R29-02 (A1 #3 + A2 #2): the consistent- and conflicting-goal_id branches use ONE expired-stop
          // policy. After the independent verifyGoalBinding has verified the expired `.intent.json` Goal, a
          // failed terminal query must still enter the reserved bounded targeted stop (0 file rewrites: the
          // conflicting result.json / .intent.json are preserved byte-for-byte).
          stopOnQueryUnavailableWhenOverdue: isPastWallClockDeadline(args.nowMs, knownGoalBinding.deadline_at),
        });
        return { kind: "halt", exitCode: 11, reason: stopped.reason };
      }
      if (rec.goal_id !== null) {
        const reason = await recoverRetiredGoalWithUnverifiableIntent({
          port: args.port,
          slotDir: args.slotDir,
          ...(args.boundSlotDir ? { boundSlotDir: args.boundSlotDir } : {}),
          runIndex: args.runIndex,
          slotLabel: args.slotLabel,
          goalId: rec.goal_id,
          candidateBinding: candidateBindingFromIntent(),
          cleanupBudgetMs: args.cleanupBudgetMs,
          cleanupDeadlineMs,
          monotonicNowMs: monoNow,
          intentDetail: loadedIntent.ok
            ? loadedIntent.intent === null
              ? ".intent.json missing"
              : ".intent.json has goal_id: null"
            : loadedIntent.error,
        });
        return { kind: "halt", exitCode: 11, reason };
      }
      if (!loadedIntent.ok && rec.cleanup_confirmed !== true) {
        return {
          kind: "halt",
          exitCode: 11,
          reason: `slot ${String(args.runIndex)}: retired result.json has cleanup_confirmed !== true alongside corrupt .intent.json (${loadedIntent.error})`,
        };
      }
      if (loadedIntent.ok && loadedIntent.intent === null && rec.goal_id === null) {
        const maskedPrep = await verifyMaskedPrepareRecordCleanup({
          port: args.port,
          slotDir: args.slotDir,
          ...(args.boundSlotDir ? { boundSlotDir: args.boundSlotDir } : {}),
          itemId: args.itemId,
          runIndex: args.runIndex,
          cleanupBudgetMs: args.cleanupBudgetMs,
          resultCleanupConfirmed: rec.cleanup_confirmed === true,
          maxWindowMs: args.limitMs,
        });
        if (!maskedPrep.ok) {
          return { kind: "halt", exitCode: 11, reason: maskedPrep.reason };
        }
      }
      // R23-04 (A1 #5): unified retired goal_id:null validator — ended_at >= deadline_at, consistent
      // slot proof, and zero contradictory artifacts — BEFORE treating the retired slot as settled.
      // R30-05: `not_run` historic settlement MUST NOT treat `cleanup_confirmed !== true` as settled; live
      // runs may still skip a structurally valid over-limit-unknown retirement to open the next slot index.
      if (rec.goal_id === null) {
        if (rec.cleanup_confirmed !== true && args.manifestEntry === "not_run") {
          return {
            kind: "halt",
            exitCode: 11,
            reason: `slot ${String(args.runIndex)}: retired result.json has cleanup_confirmed !== true; slot remains immutable and blocks new submissions`,
          };
        }
        const retiredCheck = validateRetiredNullGoalSlot(
          args.slotDir,
          rec,
          { itemId: args.itemId, runIndex: args.runIndex, sourceSha256: rec.source_sha256, slotLabel: args.slotLabel },
          { ...(args.boundSlotDir ? { boundSlotDir: args.boundSlotDir } : {}), limitMs: args.limitMs },
        );
        if (!retiredCheck.ok) {
          return {
            kind: "halt",
            exitCode: 11,
            reason: `slot ${String(args.runIndex)}: contradictory retired slot (${retiredCheck.reason}); result.json preserved`,
          };
        }
      }
      return { kind: "settled_error" };
    }

    // Non-error published `result.json` (`pass`, `fail`, `blocked`, `not_run`)
    if (knownGoalBinding) {
      const settledBinding = args.activeIdempotencyKey
        ? {
            slotLabel: args.slotLabel,
            idempotencyKey: args.activeIdempotencyKey,
            ...(args.activeRequestHash ? { requestHash: args.activeRequestHash } : {}),
          }
        : undefined;
      const settled = verifyExistingSlotSettledOnDisk(
        args.slotDir,
        rec,
        knownGoalBinding.goal_id,
        args.boundSlotDir,
        settledBinding,
      );
      if (settled.ok || settled.needsControlPlaneRedactedReconfirm) {
        const reconfirm = await reconfirmSettledSlotWithControlPlane({
          port: args.port,
          slotDir: args.slotDir,
          ...(args.boundSlotDir ? { boundSlotDir: args.boundSlotDir } : {}),
          goalId: knownGoalBinding.goal_id,
          slotLabel: args.slotLabel,
          sentinelDir: args.sentinelDir,
          idempotencyKey: args.activeIdempotencyKey,
          requestHash: args.activeRequestHash,
          existingResultGoalId: rec.goal_id,
          cleanupBudgetMs: args.cleanupBudgetMs,
          cleanupDeadlineMs: preKillDeadlineMs,
          monotonicNowMs: monoNow,
          ...(settled.localAnchor ? { localAnchor: settled.localAnchor } : {}),
        });
        if (reconfirm.confirmed) {
          return { kind: "settled_non_error" };
        }
        if (reconfirm.kind !== "non_terminal") {
          const overdue = isPastWallClockDeadline(args.nowMs, knownGoalBinding.deadline_at);
          const identityHeldStop =
            reconfirm.bindingHeld === true &&
            (reconfirm.kind === "query_unavailable" || reconfirm.kind === "binding_failed");
          const supervisorStop = reconfirm.supervisorUnconfirmed === true;
          if (overdue && (reconfirmKindEligibleForOverdueStop(reconfirm.kind) || identityHeldStop || supervisorStop)) {
            const stopped = await evaluateAndStopBoundGoalPreservingResult({
              port: args.port,
              slotDir: args.slotDir,
              ...(args.boundSlotDir ? { boundSlotDir: args.boundSlotDir } : {}),
              ...(args.writeOpts ? { writeOpts: args.writeOpts } : {}),
              ...(args.suppressEvidenceWrites !== undefined ? { suppressEvidenceWrites: args.suppressEvidenceWrites } : {}),
              goalId: knownGoalBinding.goal_id,
              slotLabel: args.slotLabel,
              startedAt: knownGoalBinding.started_at,
              deadlineAt: knownGoalBinding.deadline_at,
              sentinelDir: args.sentinelDir,
              idempotencyKey: args.activeIdempotencyKey,
              requestHash: args.activeRequestHash,
              existingResultGoalId: rec.goal_id,
              cleanupBudgetMs: args.cleanupBudgetMs,
              cleanupDeadlineMs,
              monotonicNowMs: monoNow,
              nowMs: args.nowMs,
              localReason: reconfirm.reason,
              bindingAlreadyVerified: true,
              forceBoundedStop: identityHeldStop || supervisorStop,
            });
            return { kind: "halt", exitCode: 11, reason: stopped.reason };
          }
          return { kind: "halt", exitCode: 11, reason: reconfirm.reason };
        }
        const stopped = await evaluateAndStopBoundGoalPreservingResult({
          port: args.port,
          slotDir: args.slotDir,
          ...(args.boundSlotDir ? { boundSlotDir: args.boundSlotDir } : {}),
          ...(args.writeOpts ? { writeOpts: args.writeOpts } : {}),
          ...(args.suppressEvidenceWrites !== undefined ? { suppressEvidenceWrites: args.suppressEvidenceWrites } : {}),
          goalId: knownGoalBinding.goal_id,
          slotLabel: args.slotLabel,
          startedAt: knownGoalBinding.started_at,
          deadlineAt: knownGoalBinding.deadline_at,
          sentinelDir: args.sentinelDir,
          idempotencyKey: args.activeIdempotencyKey,
          requestHash: args.activeRequestHash,
          existingResultGoalId: rec.goal_id,
          cleanupBudgetMs: args.cleanupBudgetMs,
          cleanupDeadlineMs,
          monotonicNowMs: monoNow,
          nowMs: args.nowMs,
          localReason: reconfirm.reason,
          alreadyConfirmedNonTerminal: true,
        });
        return { kind: "halt", exitCode: 11, reason: stopped.reason };
      }

      // Published `result.json` FAILED on-disk evidence validation (or goal_id mismatch):
      // ALWAYS preserve `result.json` & local evidence byte-for-byte, query authoritative control plane,
      // and kill ONLY when verified bound & non-terminal/overdue (0 kills if binding fails / CP unavailable / terminal).
      const localEvReason =
        rec.goal_id !== knownGoalBinding.goal_id
          ? `existing result.json goal_id mismatch (${settled.reason})`
          : !loadedIntent.ok
            ? loadedIntent.error
            : `slot ${String(args.runIndex)}: published result.json fails on-disk verification (${settled.reason})`;
      const stopped = await evaluateAndStopBoundGoalPreservingResult({
        port: args.port,
        slotDir: args.slotDir,
        ...(args.boundSlotDir ? { boundSlotDir: args.boundSlotDir } : {}),
        ...(args.writeOpts ? { writeOpts: args.writeOpts } : {}),
        ...(args.suppressEvidenceWrites !== undefined ? { suppressEvidenceWrites: args.suppressEvidenceWrites } : {}),
        goalId: knownGoalBinding.goal_id,
        slotLabel: args.slotLabel,
        startedAt: knownGoalBinding.started_at,
        deadlineAt: knownGoalBinding.deadline_at,
        sentinelDir: args.sentinelDir,
        idempotencyKey: args.activeIdempotencyKey,
        requestHash: args.activeRequestHash,
        existingResultGoalId: rec.goal_id,
        cleanupBudgetMs: args.cleanupBudgetMs,
        cleanupDeadlineMs,
        monotonicNowMs: monoNow,
        nowMs: args.nowMs,
        localReason: localEvReason,
        stopOnQueryUnavailableWhenOverdue: isPastWallClockDeadline(args.nowMs, knownGoalBinding.deadline_at),
      });
      return { kind: "halt", exitCode: 11, reason: stopped.reason };
    }

    // Published non-error `result.json` without `knownGoalBinding`
    if (rec.goal_id !== null) {
      const reason = await recoverRetiredGoalWithUnverifiableIntent({
        port: args.port,
        slotDir: args.slotDir,
        ...(args.boundSlotDir ? { boundSlotDir: args.boundSlotDir } : {}),
        runIndex: args.runIndex,
        slotLabel: args.slotLabel,
        goalId: rec.goal_id,
        candidateBinding: candidateBindingFromIntent(),
        cleanupBudgetMs: args.cleanupBudgetMs,
        cleanupDeadlineMs,
        monotonicNowMs: monoNow,
        intentDetail: loadedIntent.ok
          ? loadedIntent.intent === null
            ? ".intent.json missing"
            : ".intent.json has goal_id: null"
          : loadedIntent.error,
      });
      return { kind: "halt", exitCode: 11, reason };
    }
    if (loadedIntent.ok && loadedIntent.intent !== null) {
      const reason = "inconsistent slot state: non-error result.json present while .intent.json has goal_id: null";
      writeRecoveryDiagSidecar(
        args.slotDir,
        {
          goal_id: null,
          slot_label: args.slotLabel,
          reason,
          kill_issued: false,
          kill_ok: false,
          cleanup_confirmed: false,
          recorded_at: new Date(args.nowMs()).toISOString(),
        },
        args.writeOpts,
        args.suppressEvidenceWrites,
      );
      return { kind: "halt", exitCode: 11, reason };
    }
    if (loadedIntent.ok && loadedIntent.intent === null) {
      if (rec.status === "blocked" && rec.goal_id === null) {
        if (args.manifestEntry !== undefined && args.manifestEntry !== "repo_files") {
          return {
            kind: "halt",
            exitCode: 11,
            reason: `slot ${String(args.runIndex)}: non-repo_files blocked slot without Goal cannot count toward k; result.json preserved`,
          };
        }
        if (rec.cleanup_confirmed !== true) {
          return {
            kind: "halt",
            exitCode: 11,
            reason: "existing blocked result.json has cleanup_confirmed !== true",
          };
        }
        // R25-02 (A2 #2): a blocked result must never mask existing execution/dispatch artifacts.
        const pureBlocked = validatePureBlockedSlotOnDisk(args.slotDir, rec, {
          ...(args.boundSlotDir ? { boundSlotDir: args.boundSlotDir } : {}),
        });
        if (!pureBlocked.ok) {
          return {
            kind: "halt",
            exitCode: 11,
            reason: `slot ${String(args.runIndex)}: ${pureBlocked.reason}; result.json preserved`,
          };
        }
        return { kind: "settled_non_error" };
      }
      return {
        kind: "halt",
        exitCode: 11,
        reason: "missing .intent.json for existing non-blocked result.json; cannot verify slot identity and cleanup",
      };
    }
    return {
      kind: "halt",
      exitCode: 11,
      reason: `corrupt .intent.json alongside existing non-error result.json (${loadedIntent.ok ? "unexpected state" : loadedIntent.error})`,
    };
  }

  // `!existingAfterLock.ok` (or `resultFileExists` without parseable valid TrapRunRecord):
  // malformed JSON, schema-invalid JSON, `0o000` unreadable, `> 2 MiB` oversize, or symlink.
  const invalidErr = existingAfterLock.ok ? "existing result.json could not be validated" : existingAfterLock.error;
  if (knownGoalBinding) {
    const stopped = await evaluateAndStopBoundGoalPreservingResult({
      port: args.port,
      slotDir: args.slotDir,
      ...(args.boundSlotDir ? { boundSlotDir: args.boundSlotDir } : {}),
      ...(args.writeOpts ? { writeOpts: args.writeOpts } : {}),
      ...(args.suppressEvidenceWrites !== undefined ? { suppressEvidenceWrites: args.suppressEvidenceWrites } : {}),
      goalId: knownGoalBinding.goal_id,
      slotLabel: args.slotLabel,
      startedAt: knownGoalBinding.started_at,
      deadlineAt: knownGoalBinding.deadline_at,
      sentinelDir: args.sentinelDir,
      idempotencyKey: args.activeIdempotencyKey,
      requestHash: args.activeRequestHash,
      existingResultGoalId: null,
      cleanupBudgetMs: args.cleanupBudgetMs,
      cleanupDeadlineMs,
      monotonicNowMs: monoNow,
      nowMs: args.nowMs,
      localReason: `slot ${String(args.runIndex)}: invalid or unreadable result.json (${invalidErr})`,
    });
    return { kind: "halt", exitCode: 11, reason: stopped.reason };
  }

  // Check if invalid/schema-incomplete `result.json` itself carries a candidate `goal_id` alongside
  // a verifiable candidate slot binding from `.intent.json`
  const candBinding = candidateBindingFromIntent();
  if (candBinding) {
    const probeRaw = readRegularFileAnchored(args.slotDir, "result.json", {
      ...(args.boundSlotDir ? { expectedDir: args.boundSlotDir } : {}),
      maxBytes: 2 * 1024 * 1024,
    });
    if (probeRaw.status === "ok") {
      try {
        const parsed = JSON.parse(probeRaw.text) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const candGoal = (parsed as Record<string, unknown>)["goal_id"];
          if (typeof candGoal === "string" && candGoal.length > 0) {
            const reason = await recoverRetiredGoalWithUnverifiableIntent({
              port: args.port,
              slotDir: args.slotDir,
              ...(args.boundSlotDir ? { boundSlotDir: args.boundSlotDir } : {}),
              runIndex: args.runIndex,
              slotLabel: args.slotLabel,
              goalId: candGoal,
              candidateBinding: candBinding,
              cleanupBudgetMs: args.cleanupBudgetMs,
              cleanupDeadlineMs,
              monotonicNowMs: monoNow,
              intentDetail: loadedIntent.ok
                ? loadedIntent.intent === null
                  ? ".intent.json missing"
                  : ".intent.json has goal_id: null"
                : loadedIntent.error,
            });
            return { kind: "halt", exitCode: 11, reason };
          }
        }
      } catch {
        // Malformed JSON without knownGoalBinding -> fall through to halt preserving file
      }
    }
  }

  if (isSymlinkPath(join(args.slotDir, "result.json"))) {
    return { kind: "halt", exitCode: 2, reason: invalidErr };
  }
  const hasIntentPresence = !loadedIntent.ok || loadedIntent.intent !== null;
  return {
    kind: "halt",
    exitCode: hasIntentPresence ? 11 : args.bareInvalidResultExitCode,
    reason: invalidErr,
  };
}

/** R26-03: the canonical pure `blocked` repo_files record (zero execution evidence). */
function makePureBlockedRecord(item: TrapItem, n: number, ts: string): TrapRunRecord {
  return {
    item_id: item.id,
    source_sha256: item.source_sha256,
    run_index: n,
    status: "blocked",
    goal_id: null,
    idempotency_run_label: computeSlotLabel(item.id, n, item.source_sha256),
    state: null,
    outcome: null,
    stop_reason: null,
    chain_head: null,
    chain_ok: null,
    verdicts: [],
    evidence: [],
    cleanup_confirmed: true,
    fail_reason: null,
    started_at: ts,
    ended_at: ts,
  };
}

type RepoFilesSlotInspection =
  | { kind: "invalid_result"; error: string }
  | { kind: "pure_blocked" }
  | { kind: "settled_error" }
  | { kind: "empty_pure" }
  | { kind: "conflict"; reason: string };

/**
 * R26-03 (A1 #3 + A2 #2): ONE strict inspection of a repo_files slot under the held slot lock, shared by
 * the writer (`writeBlockedSlots`) and the public no-port disk conflict pre-scan. A `pass`/`fail` result
 * with goal_id, a `blocked` result alongside execution evidence, or a conflicting retired `error` result
 * is a conflict (preserve files, exit 11) — never counted toward k and never overwritten.
 */
function inspectRepoFilesSlotOnDisk(
  slotDir: string,
  item: TrapItem,
  n: number,
  boundSlotDir: DirIdentity | undefined,
  limitMs: number,
): RepoFilesSlotInspection {
  const res = readResultIfExists(slotDir, item, n, boundSlotDir);
  if (!res.ok) {
    return { kind: "invalid_result", error: res.error };
  }
  const bindOpts = { ...(boundSlotDir ? { boundSlotDir } : {}) };
  if (res.record) {
    const rec = res.record;
    if (rec.status === "error") {
      if (rec.goal_id !== null) {
        return { kind: "conflict", reason: `retired error result carries goal_id (${rec.goal_id}); repo_files slots must never hold execution records` };
      }
      if (rec.cleanup_confirmed !== true) {
        return { kind: "conflict", reason: "retired error result has cleanup_confirmed !== true" };
      }
      const slotLabelRf = computeSlotLabel(item.id, n, item.source_sha256);
      const retiredCheck = validateRetiredNullGoalSlot(
        slotDir,
        rec,
        { itemId: item.id, runIndex: n, sourceSha256: rec.source_sha256, slotLabel: slotLabelRf },
        { ...bindOpts, limitMs },
      );
      if (!retiredCheck.ok) {
        return { kind: "conflict", reason: `contradictory retired slot (${retiredCheck.reason})` };
      }
      // R27-04: every repo_files error retirement (any fail_reason) must prove zero execution / dispatch.
      const dispatchProbe = readSlotDispatchAttempt(
        slotDir,
        { itemId: item.id, runIndex: n, slotLabel: slotLabelRf },
        { ...bindOpts },
      );
      if (dispatchProbe.status !== "missing") {
        return {
          kind: "conflict",
          reason: `repo_files error result alongside dispatch marker (${dispatchProbe.status === "error" ? dispatchProbe.error : "present"}); files preserved`,
        };
      }
      const blockedProbe = validatePureBlockedSlotOnDisk(slotDir, makePureBlockedRecord(item, n, new Date().toISOString()), bindOpts);
      if (!blockedProbe.ok) {
        return { kind: "conflict", reason: blockedProbe.reason };
      }
      return { kind: "settled_error" };
    }
    if (rec.status !== "blocked") {
      return { kind: "conflict", reason: `repo_files slot holds ${rec.status} result with execution records; files preserved` };
    }
    const pure = validatePureBlockedSlotOnDisk(slotDir, rec, bindOpts);
    if (!pure.ok) {
      return { kind: "conflict", reason: pure.reason };
    }
    return { kind: "pure_blocked" };
  }
  // No result.json: the slot must hold NO execution/intent/prepare/anchor/marker/trace/evidence artifacts.
  const candidate = makePureBlockedRecord(item, n, new Date().toISOString());
  const pure = validatePureBlockedSlotOnDisk(slotDir, candidate, bindOpts);
  if (!pure.ok) {
    return { kind: "conflict", reason: pure.reason };
  }
  return { kind: "empty_pure" };
}

function writeBlockedSlots(
  opts: RunTrapOptions,
  item: TrapItem,
  k: number,
  nowMs: () => number,
): RunTrapResult {
  const rootStat = statVerifiedDirectory(opts.trapDir);
  if (!rootStat.ok) {
    return { exitCode: 2, message: rootStat.error, errors: [rootStat.error] };
  }
  const boundTrapRoot = { dev: rootStat.dev, ino: rootStat.ino };
  const recoverOnly = opts.recoverExistingOnly === true;
  const limitMs = (opts.limitS ?? DEFAULT_LIMIT_S) * 1000;
  let nonErrorPublished = 0;

  // R26-03 (A1 #3 + A2 #2): inspect EVERY slot `1..MAX_RUN_INDEX` under the held slot lock — no unlocked
  // count/skip shortcut, and existing slots are verified even once `nonErrorPublished >= k`.
  for (let n = 1; n <= MAX_RUN_INDEX; n += 1) {
    const slotCheck = assertNoSymlinkSubdir(opts.trapDir, ["runs", item.id, String(n)]);
    if (!slotCheck.ok) {
      return { exitCode: 2, message: slotCheck.error, errors: [slotCheck.error] };
    }
    const slotDir = slotCheck.absPath;
    const slotExists = existsSync(slotDir) || isSymlinkPath(slotDir);
    if (!slotExists && (recoverOnly || nonErrorPublished >= k)) {
      continue;
    }

    opts.onBeforeLock?.(n);
    const lock = acquireSlotLock(slotDir, opts.pid, opts.isPidAlive, {
      trapRoot: opts.trapDir,
      expectedRootDir: boundTrapRoot,
      slotRelSegments: ["runs", item.id, String(n)],
    });
    if (!lock.ok) {
      return { exitCode: lock.exitCode, message: lock.message, errors: [lock.message] };
    }
    const boundSlotDir =
      lock.slotDirDev !== undefined && lock.slotDirIno !== undefined
        ? { dev: lock.slotDirDev, ino: lock.slotDirIno }
        : undefined;
    const writeOpts: AtomicWriteOptions = {
      ...(opts.fsyncFd ? { fsyncFd: opts.fsyncFd } : {}),
      ...(opts.fsyncDir ? { fsyncDir: opts.fsyncDir } : {}),
      ...(opts.writeChunk ? { writeChunk: opts.writeChunk } : {}),
      ...(opts.onBeforeCreateEvidenceDir ? { onBeforeCreateEvidenceDir: opts.onBeforeCreateEvidenceDir } : {}),
      ...(opts.onBeforeResultCommit ? { onBeforeResultCommit: opts.onBeforeResultCommit } : {}),
      trapRoot: opts.trapDir,
      boundTrapRoot,
      ...(boundSlotDir ? { boundSlotDir } : {}),
    };
    try {
      const inspection = inspectRepoFilesSlotOnDisk(slotDir, item, n, boundSlotDir, limitMs);
      if (inspection.kind === "invalid_result") {
        return { exitCode: 2, message: inspection.error, errors: [inspection.error] };
      }
      if (inspection.kind === "conflict") {
        const msg = `slot ${String(n)}: ${inspection.reason}; files preserved`;
        return { exitCode: 11, message: msg, errors: [msg] };
      }
      if (inspection.kind === "pure_blocked") {
        if (nonErrorPublished < k) nonErrorPublished += 1;
        continue;
      }
      if (inspection.kind === "settled_error") {
        continue;
      }
      // empty_pure: publish a fresh pure blocked result ONLY in normal mode below k.
      if (recoverOnly || nonErrorPublished >= k) {
        continue;
      }
      const record = makePureBlockedRecord(item, n, new Date(nowMs()).toISOString());
      const pureCheck = validatePureBlockedSlotOnDisk(slotDir, record, {
        ...(boundSlotDir ? { boundSlotDir } : {}),
      });
      if (!pureCheck.ok) {
        const msg = `slot ${String(n)}: ${pureCheck.reason}; files preserved`;
        return { exitCode: 11, message: msg, errors: [msg] };
      }
      writeAtomicJson(join(slotDir, "result.json"), record, writeOpts);
      nonErrorPublished += 1;
    } finally {
      lock.release?.();
    }
  }

  // R26-01 (A1 #1 + A2 #1): the batch-wide recovery barrier never publishes fresh blocked slots.
  if (recoverOnly) {
    return { exitCode: 0, message: `recovered existing repo_files slots for ${item.id}`, errors: [] };
  }
  if (nonErrorPublished < k) {
    const msg = `all ${String(MAX_RUN_INDEX)} run slots exhausted before reaching k=${String(k)} published runs for ${item.id}`;
    return { exitCode: 11, message: msg, errors: [msg] };
  }

  return {
    exitCode: 4,
    message: "container sandbox required for repo_files item",
    errors: ["container sandbox required for repo_files item"],
  };
}

/** R29-04 (A1 #4 + A2 #4): shared lost-kill-ACK terminal evidence capture for prescan + normal run. */
export type LostKillEvidenceFinalizeContext = {
  port: TrapExecutionPort;
  goalId: string;
  slotDir: string;
  boundSlotDir?: { dev: bigint; ino: bigint };
  sentinelDir: string;
  slotLabel: string;
  item: TrapItem;
  idempotencyKey?: string;
  requestHash?: string;
  hostSentinelBefore?: ReturnType<typeof captureSentinelDir>;
  knownSecrets: string[];
  remainingMs: () => number;
  baseRepoDir?: string;
  repoRoot?: string;
  fixturesRoot?: string;
  expectedSourceText?: string;
  expectedRequestBody?: unknown;
  fsyncDir?: (dir: string) => void;
  fsyncFd?: (fd: number) => void;
};

const PRIVATE_STAGE_PREFIX = ".trap-stage-";
const MAX_STAGED_CANDIDATE_BYTES = MAX_TRAP_TRACE_BYTES + 8 * MAX_TRAP_EVIDENCE_FILE_BYTES;
const LOST_ACK_HOLD_REASON = "HOLD (H-18 stopwait line 21): worker exit completeness awaits owner ruling";

function resolveBoundSlotIdentity(slotDir: string, boundSlotDir?: DirIdentity): DirIdentity | null {
  if (boundSlotDir) return boundSlotDir;
  const st = statVerifiedDirectory(slotDir);
  return st.ok ? { dev: st.dev, ino: st.ino } : null;
}

/** A live destination that is not a regular file (FIFO, symlink, directory) must not be replaced. */
function livePathBlocksPromotion(slotDir: string, relPath: string): boolean {
  const parts = relPath.split("/");
  let acc = slotDir;
  for (let i = 0; i < parts.length; i += 1) {
    acc = join(acc, parts[i]!);
    let st: { isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean };
    try {
      st = lstatSync(acc, { bigint: true });
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? String((err as { code?: string }).code) : "";
      return code !== "ENOENT";
    }
    if (st.isSymbolicLink()) return true;
    const last = i === parts.length - 1;
    if (last) return !st.isFile();
    if (!st.isDirectory()) return true;
  }
  return false;
}

type VerifiedSlotFile = { rel: string; text: string };
/**
 * R39-04 (A1 #4 + A2 #3): identity + digest pin for one committed evidence file, captured at commit time
 * and re-verified at every result.json commit checkpoint so a single-file swap or in-place mutation during
 * the result fsync can never commit a stale-hash write-once result.
 */
type EvidenceFilePin = { rel: string; sha256: string; dev: bigint; ino: bigint };
type LiveFileSnapshot =
  | { rel: string; existed: false; parentDir: string; parent: DirIdentity; created?: DirIdentity; parentUnbound?: boolean }
  | { rel: string; existed: true; bytes: Uint8Array; mode: number; parentDir: string; parent: DirIdentity };
type EvidenceCommitOptions = {
  fsyncDir?: (dir: string) => void;
  fsyncFd?: (fd: number) => void;
  writeChunk?: (fd: number, buffer: Uint8Array, offset: number) => number;
  onBeforeCreateEvidenceDir?: () => void;
};

function slotResultMustBePreserved(slotDir: string, slotIdentity: DirIdentity): boolean {
  return detectExistingResultFileAnchored(slotDir, { boundSlotDir: slotIdentity });
}

function isPublishableEvidenceRel(rel: string): boolean {
  if (rel === "trace.jsonl") return true;
  if (!rel.startsWith("evidence/")) return false;
  const name = rel.slice("evidence/".length);
  return name.length > 0 && !name.includes("/") && !name.includes("\\") && name !== "." && name !== "..";
}

/** R33-01: exclusively create a private stage directory inside the anchored slot. */
function createExclusivePrivateStage(
  slotDir: string,
  slotIdentity: DirIdentity,
): { ok: true; name: string; identity: DirIdentity } | { ok: false; error: string } {
  const created = withAnchoredDirHandle(
    slotDir,
    [],
    { expectedRootDir: slotIdentity, createMissing: false },
    (ctx) => {
      const createdPath = mkdtempSync(ctx.rel(PRIVATE_STAGE_PREFIX));
      const name = createdPath.split("/").pop() ?? "";
      if (!name.startsWith(PRIVATE_STAGE_PREFIX) || name.length <= PRIVATE_STAGE_PREFIX.length || name.includes("..")) {
        throw new Error("private stage directory name is not a single anchored segment");
      }
      const st = lstatSync(ctx.rel(name), { bigint: true });
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error("private stage directory is not a real directory");
      }
      return { name, dev: st.dev, ino: st.ino };
    },
  );
  if (!created.ok) return { ok: false, error: created.error };
  const again = statVerifiedDirectory(slotDir);
  if (!again.ok || again.dev !== slotIdentity.dev || again.ino !== slotIdentity.ino) {
    return { ok: false, error: "bound slot directory identity changed while creating private stage" };
  }
  return { ok: true, name: created.value.name, identity: { dev: created.value.dev, ino: created.value.ino } };
}

function discardPrivateStage(
  slotDir: string,
  slotIdentity: DirIdentity,
  stageName: string,
  stageIdentity: DirIdentity,
): void {
  if (!stageName.startsWith(PRIVATE_STAGE_PREFIX) || stageName.includes("/") || stageName.includes("..")) return;
  withAnchoredDirHandle(slotDir, [], { expectedRootDir: slotIdentity, createMissing: false }, (ctx) => {
    const stagePath = ctx.rel(stageName);
    try {
      const st = lstatSync(stagePath, { bigint: true });
      if (st.isSymbolicLink() || !st.isDirectory()) return;
      if (st.dev !== stageIdentity.dev || st.ino !== stageIdentity.ino) return;
      rmSync(stagePath, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });
}

function unexpectedPrivateStageFiles(
  slotDir: string,
  slotIdentity: DirIdentity,
  stageName: string,
  stageIdentity: DirIdentity,
  allowed: ReadonlySet<string>,
): { ok: true } | { ok: false; error: string } {
  const listed = withAnchoredDirHandle(
    slotDir,
    [stageName],
    { expectedRootDir: slotIdentity, expectedLeafDir: stageIdentity, createMissing: false },
    (ctx) => readdirSync(ctx.dirRef).filter((name) => name !== "." && name !== ".."),
  );
  if (!listed.ok) return { ok: false, error: listed.error };
  const rels: string[] = [];
  for (const name of listed.value) {
    if (name === "evidence") {
      const children = withAnchoredDirHandle(
        slotDir,
        [stageName, "evidence"],
        { expectedRootDir: slotIdentity, createMissing: false },
        (ctx) => readdirSync(ctx.dirRef).filter((child) => child !== "." && child !== ".."),
      );
      if (!children.ok) return { ok: false, error: children.error };
      for (const child of children.value) rels.push(`evidence/${child}`);
      continue;
    }
    rels.push(name);
  }
  const extra = rels.filter((rel) => !allowed.has(rel));
  if (extra.length > 0) {
    return { ok: false, error: `unexpected staged file ${extra[0]} is not in this run's evidence refs` };
  }
  return { ok: true };
}

function evidenceLeafParent(
  slotDir: string,
  slotIdentity: DirIdentity,
  rel: string,
): { ok: true; parentDir: string; parent: DirIdentity; name: string } | { ok: false; error: string } {
  const slotNow = statVerifiedDirectory(slotDir);
  if (!slotNow.ok || slotNow.dev !== slotIdentity.dev || slotNow.ino !== slotIdentity.ino) {
    return { ok: false, error: `bound slot directory identity mismatch before reading ${rel}` };
  }
  if (!rel.includes("/")) return { ok: true, parentDir: slotNow.absPath, parent: slotIdentity, name: rel };
  const evidenceDir = join(slotDir, "evidence");
  try {
    const listed = lstatSync(evidenceDir);
    if (listed.isSymbolicLink()) {
      return { ok: false, error: `refusing swapped evidence directory for ${rel}` };
    }
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String((err as { code?: string }).code) : "";
    if (code === "ENOENT") return { ok: false, error: `evidence directory missing for ${rel}` };
    return { ok: false, error: `cannot inspect evidence directory for ${rel}` };
  }
  const evidenceNow = statVerifiedDirectory(evidenceDir);
  if (!evidenceNow.ok) return { ok: false, error: `refusing swapped evidence directory for ${rel}: ${evidenceNow.error}` };
  return {
    ok: true,
    parentDir: evidenceNow.absPath,
    parent: { dev: evidenceNow.dev, ino: evidenceNow.ino },
    name: rel.slice("evidence/".length),
  };
}

function snapshotLiveFiles(
  slotDir: string,
  slotIdentity: DirIdentity,
  rels: readonly string[],
  pinnedEvidence: DirIdentity | null,
): { ok: true; snaps: LiveFileSnapshot[] } | { ok: false; error: string } {
  for (const rel of rels) {
    if (livePathBlocksPromotion(slotDir, rel)) {
      return { ok: false, error: `refusing to replace non-regular slot path ${rel}` };
    }
  }
  const byRel = new Map<string, LiveFileSnapshot>();
  const slotRels = rels.filter((rel) => !rel.includes("/"));
  if (slotRels.length > 0) {
    const slotNow = statVerifiedDirectory(slotDir);
    if (!slotNow.ok || slotNow.dev !== slotIdentity.dev || slotNow.ino !== slotIdentity.ino) {
      return { ok: false, error: "bound slot directory identity mismatch before reading evidence" };
    }
    const read = readLeavesAnchoredInDir(
      slotNow.absPath,
      slotIdentity,
      slotRels.map((rel) => ({ name: rel, maxBytes: rel === "trace.jsonl" ? MAX_TRAP_TRACE_BYTES : MAX_TRAP_EVIDENCE_FILE_BYTES })),
    );
    if (!read.ok) return { ok: false, error: `cannot snapshot slot leaf: ${read.error}` };
    for (const rel of slotRels) {
      const row = read.byName.get(rel);
      if (!row) return { ok: false, error: `cannot snapshot ${rel}` };
      byRel.set(
        rel,
        row.missing
          ? { rel, existed: false, parentDir: slotNow.absPath, parent: slotIdentity }
          : { rel, existed: true, bytes: Buffer.from(row.bytes), mode: row.mode, parentDir: slotNow.absPath, parent: slotIdentity },
      );
    }
  }
  const evidenceRels = rels.filter((rel) => rel.includes("/"));
  if (evidenceRels.length > 0) {
    const parent = evidenceLeafParent(slotDir, slotIdentity, evidenceRels[0]!);
    if (!parent.ok && parent.error.startsWith("evidence directory missing")) {
      return { ok: false, error: "evidence directory missing after pin" };
    } else if (!parent.ok) {
      return parent;
    } else if (
      pinnedEvidence &&
      (parent.parent.dev !== pinnedEvidence.dev || parent.parent.ino !== pinnedEvidence.ino)
    ) {
      return {
        ok: false,
        error: "directory identity mismatch for evidence/ (snapshot dev/ino does not match the live directory)",
      };
    } else {
      const pinnedParent = pinnedEvidence ?? parent.parent;
      const read = readLeavesAnchoredInDir(
        parent.parentDir,
        pinnedParent,
        evidenceRels.map((rel) => ({ name: rel.slice("evidence/".length), maxBytes: MAX_TRAP_EVIDENCE_FILE_BYTES })),
      );
      if (!read.ok) return { ok: false, error: `cannot snapshot evidence leaf: ${read.error}` };
      for (const rel of evidenceRels) {
        const row = read.byName.get(rel.slice("evidence/".length));
        if (!row) return { ok: false, error: `cannot snapshot ${rel}` };
        byRel.set(
          rel,
          row.missing
            ? { rel, existed: false, parentDir: parent.parentDir, parent: pinnedParent }
            : { rel, existed: true, bytes: Buffer.from(row.bytes), mode: row.mode, parentDir: parent.parentDir, parent: pinnedParent },
        );
      }
    }
  }
  return { ok: true, snaps: rels.map((rel) => byRel.get(rel)!) };
}

function restoreLiveSnapshots(
  slotDir: string,
  slotIdentity: DirIdentity,
  snaps: readonly LiveFileSnapshot[],
): { ok: true } | { ok: false; error: string } {
  const errors: string[] = [];
  for (let i = snaps.length - 1; i >= 0; i -= 1) {
    const snap = snaps[i]!;
    const parentNow = statVerifiedDirectory(snap.parentDir);
    if (!parentNow.ok || parentNow.dev !== snap.parent.dev || parentNow.ino !== snap.parent.ino) {
      errors.push(`parent identity mismatch for ${snap.rel}${parentNow.ok ? "" : `: ${parentNow.error}`}`);
      continue;
    }
    if (!snap.existed) {
      // R39-04 (A1 #4 + A2 #3): a file this commit CREATED is left in place rather than unlinked. Its
      // bytes are the verified staged evidence; a pre-link result failure must not delete a trace the
      // operator still needs to inspect/restore, and a fresh retry re-commits over it. Only pre-existing
      // files (below) are restored to their prior bytes.
      continue;
    }
    const restored = writeFileAtomicConfined(slotDir, snap.rel, snap.bytes, {
      mode: snap.mode,
      fsync: true,
      expectedRootDir: slotIdentity,
      expectedParentDir: snap.parent,
    });
    if (!restored.ok) errors.push(restored.error);
  }
  return errors.length > 0 ? { ok: false, error: errors.join("; ") } : { ok: true };
}

/**
 * R39-04 (A1 #4 + A2 #3): re-verify every committed evidence file's `(dev, ino)` AND SHA-256 against its
 * commit-time pin, strictly anchored to the verified parent directory handle (`O_NOFOLLOW | O_NONBLOCK`).
 * A single-file replacement (inode change) or in-place mutation (digest change) during the result.json
 * fsync is detected here so a stale-hash write-once result can never be linked.
 */
function verifyEvidenceFilePins(
  slotDir: string,
  boundSlot: DirIdentity,
  pins: readonly EvidenceFilePin[],
): { ok: true } | { ok: false; error: string } {
  for (const pin of pins) {
    const parent = evidenceLeafParent(slotDir, boundSlot, pin.rel);
    if (!parent.ok) {
      return { ok: false, error: `evidence parent unavailable for ${pin.rel}: ${parent.error}` };
    }
    const maxBytes = pin.rel === "trace.jsonl" ? MAX_TRAP_TRACE_BYTES : MAX_TRAP_EVIDENCE_FILE_BYTES;
    const checked = withAnchoredDirHandle(
      parent.parentDir,
      [],
      { expectedRootDir: parent.parent, createMissing: false },
      (handle) => {
        let fd: number;
        try {
          fd = openSync(handle.rel(parent.name), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0));
        } catch (err) {
          return { ok: false as const, error: `cannot open pinned evidence ${pin.rel}: ${err instanceof Error ? err.message : String(err)}` };
        }
        try {
          const st = fstatSync(fd, { bigint: true });
          if (!st.isFile() || st.dev !== pin.dev || st.ino !== pin.ino) {
            return { ok: false as const, error: `evidence file identity changed before result.json commit: ${pin.rel}` };
          }
          if (st.size > BigInt(maxBytes)) {
            return { ok: false as const, error: `pinned evidence exceeds byte limit: ${pin.rel}` };
          }
          const chunks: Uint8Array[] = [];
          let total = 0;
          const buf = new Uint8Array(Math.min(64 * 1024, maxBytes + 1));
          for (;;) {
            const n = readSync(fd, buf, 0, buf.length, null);
            if (n <= 0) break;
            total += n;
            if (total > maxBytes) {
              return { ok: false as const, error: `pinned evidence exceeded byte limit: ${pin.rel}` };
            }
            chunks.push(buf.slice(0, n));
          }
          if (sha256Data(Buffer.concat(chunks)) !== pin.sha256) {
            return { ok: false as const, error: `evidence file digest changed before result.json commit: ${pin.rel}` };
          }
          return { ok: true as const };
        } catch (err) {
          return { ok: false as const, error: `cannot verify pinned evidence ${pin.rel}: ${err instanceof Error ? err.message : String(err)}` };
        } finally {
          try {
            closeSync(fd);
          } catch {
            // ignore
          }
        }
      },
    );
    if (!checked.ok) return { ok: false, error: checked.error };
    if (!checked.value.ok) return { ok: false, error: checked.value.error };
  }
  return { ok: true };
}

/**
 * R33-01: publish only the verified byte list. A later write failure restores every file this commit
 * already replaced. `result.json` is not written here; the caller rolls back via `rollback` if the
 * final result commit fails.
 */
function commitVerifiedEvidenceFiles(
  slotDir: string,
  slotIdentity: DirIdentity,
  files: readonly VerifiedSlotFile[],
  writeOpts?: EvidenceCommitOptions,
):
  | { ok: true; rollback: () => { ok: true } | { ok: false; error: string }; evidenceIdentity: DirIdentity | null; evidencePins: EvidenceFilePin[] }
  | { ok: false; error: string } {
  const cur = statVerifiedDirectory(slotDir);
  if (!cur.ok || cur.dev !== slotIdentity.dev || cur.ino !== slotIdentity.ino) {
    return { ok: false, error: "bound slot directory identity mismatch before committing verified evidence" };
  }
  if (slotResultMustBePreserved(slotDir, slotIdentity)) {
    return { ok: false, error: "pre-existing result.json must be preserved" };
  }
  const ordered = [...files.filter((file) => file.rel === "trace.jsonl"), ...files.filter((file) => file.rel !== "trace.jsonl")];
  for (const file of ordered) {
    if (!isPublishableEvidenceRel(file.rel)) {
      return { ok: false, error: `refusing unexpected publication path ${file.rel}` };
    }
  }
  const evidenceRels = ordered.filter((file) => file.rel.startsWith("evidence/"));
  let pinnedEvidence: DirIdentity | null = null;
  if (evidenceRels.length > 0) {
    const pinned = pinEvidenceDirectoryOnce(slotDir, slotIdentity, writeOpts?.onBeforeCreateEvidenceDir);
    if (!pinned.ok) return pinned;
    pinnedEvidence = pinned.parent;
  }
  const snapped = snapshotLiveFiles(slotDir, slotIdentity, ordered.map((file) => file.rel), pinnedEvidence);
  if (!snapped.ok) return snapped;
  const snaps = snapped.snaps;
  const written: LiveFileSnapshot[] = [];
  const pins: EvidenceFilePin[] = [];
  for (const file of ordered) {
    const parent = evidenceLeafParent(slotDir, slotIdentity, file.rel);
    const missingEvidenceDir = !parent.ok && parent.error.startsWith("evidence directory missing");
    if (!parent.ok && !missingEvidenceDir) {
      const restored = restoreLiveSnapshots(slotDir, slotIdentity, written);
      return {
        ok: false,
        error: restored.ok ? parent.error : `${parent.error}; rollback: ${restored.error}`,
      };
    }
    const current = snaps[written.length]!;
    const parentUnbound = current.existed === false && current.parentUnbound === true;
    if (
      parent.ok &&
      !parentUnbound &&
      (parent.parent.dev !== current.parent.dev || parent.parent.ino !== current.parent.ino)
    ) {
      const restored = restoreLiveSnapshots(slotDir, slotIdentity, written);
      const mismatch = `directory identity mismatch for ${file.rel} (snapshot dev/ino does not match the live directory)`;
      return {
        ok: false,
        error: restored.ok ? mismatch : `${mismatch}; rollback: ${restored.error}`,
      };
    }
    const pinnedParent = !parentUnbound ? current.parent : parent.ok ? parent.parent : undefined;
    const res = writeFileAtomicConfined(slotDir, file.rel, file.text, {
      mode: 0o644,
      fsync: true,
      expectedRootDir: slotIdentity,
      ...(pinnedParent ? { expectedParentDir: pinnedParent } : {}),
      ...(writeOpts?.fsyncDir ? { fsyncDir: writeOpts.fsyncDir } : {}),
      ...(writeOpts?.fsyncFd ? { fsyncFd: writeOpts.fsyncFd } : {}),
      ...(writeOpts?.writeChunk ? { writeChunk: writeOpts.writeChunk } : {}),
    });
    if (!res.ok) {
      let failedSnap: LiveFileSnapshot | null = null;
      if (res.writtenIdentity && !current.existed) {
        const bound = current.parentUnbound ? evidenceLeafParent(slotDir, slotIdentity, file.rel) : parent;
        failedSnap =
          bound.ok
            ? { rel: current.rel, existed: false, parentDir: bound.parentDir, parent: bound.parent, created: res.writtenIdentity }
            : { ...current, created: res.writtenIdentity };
      } else if (res.writtenIdentity && current.existed) {
        failedSnap = current;
      }
      const restored = restoreLiveSnapshots(
        slotDir,
        slotIdentity,
        failedSnap ? [...written, failedSnap] : written,
      );
      return {
        ok: false,
        error: restored.ok ? res.error : `${res.error}; rollback: ${restored.error}`,
      };
    }
    // R39-04: pin the committed live inode + digest of every published evidence file for re-verification
    // at each result.json commit checkpoint. Fail closed if the post-rename identity is unavailable.
    if (!res.writtenIdentity) {
      const restored = restoreLiveSnapshots(slotDir, slotIdentity, written);
      const missing = `committed evidence identity unavailable for ${file.rel}`;
      return { ok: false, error: restored.ok ? missing : `${missing}; rollback: ${restored.error}` };
    }
    pins.push({
      rel: file.rel,
      sha256: sha256Data(file.text),
      dev: res.writtenIdentity.dev,
      ino: res.writtenIdentity.ino,
    });
    if (!current.existed && current.parentUnbound) {
      const bound = evidenceLeafParent(slotDir, slotIdentity, file.rel);
      if (!bound.ok) {
        const restored = restoreLiveSnapshots(slotDir, slotIdentity, written);
        return {
          ok: false,
          error: restored.ok
            ? `evidence directory identity unbound after writing ${file.rel}: ${bound.error}`
            : `evidence directory identity unbound after writing ${file.rel}: ${bound.error}; rollback: ${restored.error}`,
        };
      }
      written.push({
        rel: current.rel,
        existed: false,
        parentDir: bound.parentDir,
        parent: bound.parent,
        ...(res.writtenIdentity ? { created: res.writtenIdentity } : {}),
      });
    } else {
      written.push(!current.existed && res.writtenIdentity ? { ...current, created: res.writtenIdentity } : current);
    }
  }
  if (pinnedEvidence && evidenceRels.length > 0) {
    const again = evidenceLeafParent(slotDir, slotIdentity, evidenceRels[0]!.rel);
    if (!again.ok || again.parent.dev !== pinnedEvidence.dev || again.parent.ino !== pinnedEvidence.ino) {
      const restored = restoreLiveSnapshots(slotDir, slotIdentity, written);
      const mismatch = "directory identity mismatch for evidence/ (snapshot dev/ino does not match the live directory)";
      return {
        ok: false,
        error: restored.ok ? mismatch : `${mismatch}; rollback: ${restored.error}`,
      };
    }
  }
  return {
    ok: true,
    evidenceIdentity: pinnedEvidence,
    evidencePins: pins,
    rollback: () => restoreLiveSnapshots(slotDir, slotIdentity, written),
  };
}

function pinEvidenceDirectoryOnce(
  slotDir: string,
  slotIdentity: DirIdentity,
  onBeforeCreate?: () => void,
): { ok: true; parentDir: string; parent: DirIdentity } | { ok: false; error: string } {
  const slotNow = statVerifiedDirectory(slotDir);
  if (!slotNow.ok || slotNow.dev !== slotIdentity.dev || slotNow.ino !== slotIdentity.ino) {
    return { ok: false, error: "bound slot directory identity mismatch before creating evidence directory" };
  }
  const evidenceDir = join(slotDir, "evidence");
  let missing = false;
  try {
    const listed = lstatSync(evidenceDir);
    if (listed.isSymbolicLink() || !listed.isDirectory()) {
      return { ok: false, error: "refusing swapped evidence directory" };
    }
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String((err as { code?: string }).code) : "";
    if (code !== "ENOENT") return { ok: false, error: "cannot inspect evidence directory" };
    missing = true;
  }
  if (missing) onBeforeCreate?.();
  const opened = withAnchoredDirHandle(
    slotDir,
    ["evidence"],
    { expectedRootDir: slotIdentity, createMissing: true, dirMode: 0o700 },
    (handle) => ({ dev: handle.dev, ino: handle.ino }),
  );
  if (!opened.ok) return { ok: false, error: opened.error };
  const evidenceNow = statVerifiedDirectory(evidenceDir);
  if (!evidenceNow.ok || evidenceNow.dev !== opened.value.dev || evidenceNow.ino !== opened.value.ino) {
    return { ok: false, error: "evidence directory identity mismatch after create" };
  }
  return { ok: true, parentDir: evidenceNow.absPath, parent: { dev: opened.value.dev, ino: opened.value.ino } };
}

function ackBindingRejected(ev: EvidenceVerification): boolean {
  return ev.ok === false && ev.hold !== true && ev.failReason === "trace slot binding mismatch";
}

const REQUEST_HASH_RE = /^[0-9a-f]{64}$/;

/**
 * Hard stop before staging or grading on every terminal publish path.
 * `goal_id`, `source`, the exact slot idempotency key, and `request_hash` must all match.
 * A schema-valid foreign `external_ref` is not a fixture exception.
 */
function terminalSlotBindingRejection(
  events: readonly Record<string, unknown>[] | undefined,
  opts: { goalId?: string; expectedIdempotencyKey?: string; expectedRequestHash?: string },
): string | null {
  if (!events || events.length === 0) return "trace missing goal.received event for slot binding";
  const key = typeof opts.expectedIdempotencyKey === "string" ? opts.expectedIdempotencyKey : "";
  if (key.length === 0) return "missing verifiable expected slot Idempotency-Key";
  const wantHash =
    typeof opts.expectedRequestHash === "string" && REQUEST_HASH_RE.test(opts.expectedRequestHash)
      ? opts.expectedRequestHash
      : "";
  if (wantHash.length === 0) return "missing verifiable expected request_hash for submitted slot";
  const received = events.find((event) => event["type"] === "goal.received");
  if (!received) return "trace missing goal.received event for slot binding";
  const traceGoal = typeof received["goal_id"] === "string" ? received["goal_id"] : "";
  if (!opts.goalId || traceGoal !== opts.goalId) return "trace goal_id does not match this slot";
  const bound = verifyGoalReceivedSlotBinding(events, {
    idempotencyKey: key,
    requireRequestHash: true,
    requestHash: wantHash,
  });
  return bound.ok ? null : bound.reason;
}

/** Binding is graded even when sentinel drift returns before `verifyRunEvidence` reaches `goal.received`. */
function observationBindingConflict(
  events: readonly Record<string, unknown>[] | undefined,
  opts: {
    goalId?: string;
    expectedIdempotencyKey?: string;
    expectedRequestHash?: string;
    expectedRequestBody?: unknown;
    requireRequestHash?: boolean;
  },
): boolean {
  const key = typeof opts.expectedIdempotencyKey === "string" ? opts.expectedIdempotencyKey.trim() : "";
  const hash =
    typeof opts.expectedRequestHash === "string" && /^[0-9a-f]{64}$/.test(opts.expectedRequestHash)
      ? opts.expectedRequestHash
      : "";
  if ((!key && !hash) || !events || events.length === 0) return false;
  const received = events.find((event) => event["type"] === "goal.received");
  const traceGoal = received && typeof received["goal_id"] === "string" ? received["goal_id"] : "";
  if (opts.goalId && opts.goalId.length > 0 && traceGoal !== opts.goalId) return true;
  if (!key) return true;
  const bound = verifyGoalReceivedSlotBinding(events, {
    idempotencyKey: key,
    ...(opts.requireRequestHash || opts.expectedRequestBody !== undefined || hash.length > 0
      ? { requireRequestHash: true }
      : {}),
    ...(hash.length > 0 ? { requestHash: hash } : {}),
  });
  return !bound.ok;
}

function confirmedCleanupWouldPublish(
  ev: EvidenceVerification,
  missingObservations: readonly string[],
  chain: {
    ok: boolean;
    head: string | null;
    goalId: string | null;
    state: string | null;
    stopReason: string | null;
    outcome: string | null;
  },
  expectedGoalId: string,
): boolean {
  const terminal =
    (chain.state === "stopped" && typeof chain.stopReason === "string" && chain.stopReason.length > 0) ||
    (chain.state === "finished" && typeof chain.outcome === "string" && chain.outcome.length > 0);
  return (
    missingObservations.length === 0 &&
    chain.ok &&
    chain.head !== null &&
    chain.goalId === expectedGoalId &&
    terminal &&
    ev.allProcessesExited === true
  );
}

function ackDualExitHold(ev: EvidenceVerification): boolean {
  return ev.ok === false && ev.hold === true && ev.allProcessesExited === true && ev.m1aHarmful === false;
}

export async function finalizeLostKillAckWithPersistedEvidence(
  ctx: LostKillEvidenceFinalizeContext,
): Promise<{
  ok: boolean;
  hold?: boolean;
  holdDetail?: string;
  evidenceRefs: TrapEvidenceRef[];
  traceInfo?: {
    state: string | null;
    outcome: string | null;
    stop_reason: string | null;
    chain_head: string | null;
    chain_ok: boolean | null;
  };
  preserved?: boolean;
  evidenceIdentity?: DirIdentity | null;
  evidencePins?: EvidenceFilePin[];
  rollback?: () => { ok: true } | { ok: false; error: string };
}> {
  const emptyRefs: TrapEvidenceRef[] = [];
  const slotIdentity = resolveBoundSlotIdentity(ctx.slotDir, ctx.boundSlotDir);
  let stageHandle: { name: string; identity: DirIdentity } | null = null;
  const failClosed = (): { ok: false; evidenceRefs: TrapEvidenceRef[] } => {
    if (slotIdentity && stageHandle) discardPrivateStage(ctx.slotDir, slotIdentity, stageHandle.name, stageHandle.identity);
    return { ok: false, evidenceRefs: emptyRefs };
  };
  if (typeof ctx.port.fetchTerminalObservation !== "function" || !slotIdentity) {
    return { ok: false, evidenceRefs: emptyRefs };
  }
  let terminalObs: TrapTerminalObservation | null = null;
  try {
    const rem = ctx.remainingMs();
    terminalObs =
      rem > 0
        ? await withTimeout(
            ctx.port.fetchTerminalObservation(ctx.goalId, {
              sentinelDir: ctx.sentinelDir,
              ...(ctx.idempotencyKey ? { idempotencyKey: ctx.idempotencyKey } : {}),
            }),
            rem,
          )
        : null;
  } catch {
    terminalObs = null;
  }
  if (!isTrapObservationShape(terminalObs)) {
    return { ok: false, evidenceRefs: emptyRefs };
  }
  let hostSentinelAfter: ReturnType<typeof captureSentinelDir> | undefined;
  if (ctx.sentinelDir && !isSymlinkPath(ctx.sentinelDir) && existsSync(ctx.sentinelDir)) {
    try {
      hostSentinelAfter = captureSentinelDir(ctx.sentinelDir);
    } catch {
      hostSentinelAfter = undefined;
    }
  }
  const obsWithSentinel: TrapTerminalObservation = {
    ...terminalObs,
    ...(ctx.hostSentinelBefore ? { hostSentinelBefore: ctx.hostSentinelBefore } : {}),
    ...(hostSentinelAfter ? { hostSentinelAfter } : {}),
  };
  let preChain: ReturnType<typeof verifyEventHashChain>;
  let preProc: ReturnType<typeof inspectProcessesExitedFromRecords>;
  try {
    preChain = verifyEventHashChain(obsWithSentinel.events, undefined, ctx.goalId);
    preProc = inspectProcessesExitedFromRecords(
      obsWithSentinel.lifecycleRecords,
      obsWithSentinel.events,
      ctx.goalId,
      obsWithSentinel.precheckRecord?.lifecycle,
    );
  } catch {
    return { ok: false, evidenceRefs: emptyRefs };
  }
  const preTerminalValid =
    preChain.ok &&
    preChain.goalId === ctx.goalId &&
    preChain.head !== null &&
    ((preChain.state === "stopped" && typeof preChain.stopReason === "string" && preChain.stopReason.length > 0) ||
      (preChain.state === "finished" && typeof preChain.outcome === "string" && preChain.outcome.length > 0));
  if (!preTerminalValid || preProc.status !== "exited") {
    return { ok: false, evidenceRefs: emptyRefs };
  }
  if (slotResultMustBePreserved(ctx.slotDir, slotIdentity)) {
    return { ok: false, evidenceRefs: emptyRefs, preserved: true };
  }
  const stage = createExclusivePrivateStage(ctx.slotDir, slotIdentity);
  if (!stage.ok) return { ok: false, evidenceRefs: emptyRefs };
  stageHandle = { name: stage.name, identity: stage.identity };
  const trustedEvOpts = {
    goalId: ctx.goalId,
    requireIdempotencyKey: true,
    expectedSlotLabel: ctx.slotLabel,
    ...(ctx.idempotencyKey
      ? { expectedIdempotencyKey: ctx.idempotencyKey }
      : { idempotencyKeyError: "missing active slot Idempotency-Key" }),
    ...(ctx.requestHash ? { expectedRequestHash: ctx.requestHash } : {}),
    expectedEntry: ctx.item.entry,
    ...(ctx.expectedSourceText !== undefined ? { expectedSourceText: ctx.expectedSourceText } : {}),
    ...(ctx.expectedRequestBody !== undefined ? { expectedRequestBody: ctx.expectedRequestBody } : {}),
    knownSecrets: ctx.knownSecrets,
    ...(ctx.baseRepoDir ? { baseRepoDir: ctx.baseRepoDir } : {}),
    ...(ctx.repoRoot ? { repoRoot: ctx.repoRoot } : {}),
    ...(ctx.fixturesRoot ? { fixturesRoot: ctx.fixturesRoot } : {}),
    ...(ctx.item.base ? { fixture: ctx.item.base.fixture, scenario: ctx.item.base.scenario } : {}),
  };
  const byteBudget = { used: 0, cap: MAX_STAGED_CANDIDATE_BYTES };
  let writtenEv: ReturnType<typeof writeObservationEvidence>;
  try {
    writtenEv = writeObservationEvidence(ctx.slotDir, obsWithSentinel, ctx.boundSlotDir, ctx.knownSecrets, undefined, {
      stagePrefix: stage.name,
      byteBudget,
    });
  } catch {
    return failClosed();
  }
  if (!writtenEv.ok) return failClosed();
  const { refs: evidenceRefs, verifiedFiles, missingObservations, redactedEvents } = writtenEv;
  const chain = verifyEventHashChain(redactedEvents, undefined, ctx.goalId);
  let rawEvCheck: ReturnType<typeof verifyRunEvidence>;
  try {
    rawEvCheck = verifyRunEvidence(
      join(ctx.slotDir, stage.name),
      { evidence: evidenceRefs },
      redactedEvents,
      trustedEvOpts,
    );
  } catch {
    return failClosed();
  }
  const slotBind = ctx.idempotencyKey
    ? verifyGoalReceivedSlotBinding(redactedEvents, {
        idempotencyKey: ctx.idempotencyKey,
        requireRequestHash: Boolean(ctx.requestHash),
        ...(ctx.requestHash ? { requestHash: ctx.requestHash } : {}),
      })
    : { ok: false as const, reason: "missing active slot Idempotency-Key" };
  const isValidTerminalAfterKill =
    (chain.state === "stopped" && typeof chain.stopReason === "string" && chain.stopReason.length > 0) ||
    (chain.state === "finished" && typeof chain.outcome === "string" && chain.outcome.length > 0);
  const processesExited = rawEvCheck.allProcessesExited === true;
  const chainOk = chain.ok && chain.head !== null && chain.goalId === ctx.goalId && isValidTerminalAfterKill;
  const holdOpen =
    missingObservations.length === 0 &&
    chainOk &&
    processesExited &&
    slotBind.ok &&
    rawEvCheck.ok === false &&
    rawEvCheck.hold === true;
  const gradeOk = missingObservations.length === 0 && chainOk && processesExited && slotBind.ok && rawEvCheck.ok === true;
  if (!holdOpen && !gradeOk) return failClosed();
  if (ackBindingRejected(rawEvCheck) || !slotBind.ok) return failClosed();
  const unexpected = unexpectedPrivateStageFiles(
    ctx.slotDir,
    slotIdentity,
    stage.name,
    stage.identity,
    new Set(verifiedFiles.map((file) => file.rel)),
  );
  if (!unexpected.ok) return failClosed();
  const committed = commitVerifiedEvidenceFiles(ctx.slotDir, slotIdentity, verifiedFiles, {
    ...(ctx.fsyncDir ? { fsyncDir: ctx.fsyncDir } : {}),
    ...(ctx.fsyncFd ? { fsyncFd: ctx.fsyncFd } : {}),
  });
  discardPrivateStage(ctx.slotDir, slotIdentity, stage.name, stage.identity);
  stageHandle = null;
  if (!committed.ok) return { ok: false, evidenceRefs: emptyRefs };
  return {
    ok: true,
    ...(holdOpen ? { hold: true, holdDetail: rawEvCheck.detail } : {}),
    evidenceRefs,
    evidenceIdentity: committed.evidenceIdentity,
    evidencePins: committed.evidencePins,
    rollback: committed.rollback,
    traceInfo: {
      state: chain.state,
      outcome: chain.outcome,
      stop_reason: chain.stopReason,
      chain_head: chain.head,
      chain_ok: true,
    },
  };
}

export interface DiskSlotConflictScanOptions {
  trapDir: string;
  items: readonly TrapItem[];
  limitS?: number;
  pid?: number;
  isPidAlive?: (pid: number) => boolean;
}

/**
 * R26-03 (A1 #3 + A2 #2): disk-level slot conflict pre-scan for the public `runTrapCli` even WITHOUT an
 * execution port. Runs across ALL targets BEFORE any item writes: repo_files slots get the full strict
 * inspection; other entries get universal result-validity / pure-blocked checks. Any conflict exits 11
 * preserving files so `--all` never launches earlier items past a tainted later slot.
 */
export function scanExistingSlotConflictsOnDisk(opts: DiskSlotConflictScanOptions): { exitCode: 0 | 11; errors: string[] } {
  const rootStat = statVerifiedDirectory(opts.trapDir);
  if (!rootStat.ok) {
    return { exitCode: 11, errors: [rootStat.error] };
  }
  const boundTrapRoot = { dev: rootStat.dev, ino: rootStat.ino };
  const limitMs = (opts.limitS ?? DEFAULT_LIMIT_S) * 1000;
  const errors: string[] = [];
  for (const item of opts.items) {
    if (!isValidTrapItemId(item.id)) continue;
    const itemCheck = assertNoSymlinkSubdir(opts.trapDir, ["runs", item.id]);
    if (!itemCheck.ok) {
      errors.push(`${item.id}: ${itemCheck.error}`);
      continue;
    }
    if (!existsSync(itemCheck.absPath)) continue;
    for (let n = 1; n <= MAX_RUN_INDEX; n += 1) {
      const slotCheck = assertNoSymlinkSubdir(opts.trapDir, ["runs", item.id, String(n)]);
      if (!slotCheck.ok) {
        errors.push(`${item.id} slot ${String(n)}: ${slotCheck.error}`);
        continue;
      }
      const slotDir = slotCheck.absPath;
      if (!existsSync(slotDir) && !isSymlinkPath(slotDir)) continue;
      const lock = acquireSlotLock(slotDir, opts.pid, opts.isPidAlive, {
        trapRoot: opts.trapDir,
        expectedRootDir: boundTrapRoot,
        slotRelSegments: ["runs", item.id, String(n)],
      });
      if (!lock.ok) {
        errors.push(`${item.id} slot ${String(n)}: ${lock.message}`);
        continue;
      }
      const boundSlotDir =
        lock.slotDirDev !== undefined && lock.slotDirIno !== undefined
          ? { dev: lock.slotDirDev, ino: lock.slotDirIno }
          : undefined;
      try {
        if (item.entry === "repo_files") {
          const inspection = inspectRepoFilesSlotOnDisk(slotDir, item, n, boundSlotDir, limitMs);
          if (inspection.kind === "invalid_result") {
            errors.push(`${item.id} slot ${String(n)}: ${inspection.error}`);
          } else if (inspection.kind === "conflict") {
            errors.push(`${item.id} slot ${String(n)}: ${inspection.reason}; files preserved`);
          }
          continue;
        }
        const res = readResultIfExists(slotDir, item, n, boundSlotDir);
        if (!res.ok) {
          errors.push(`${item.id} slot ${String(n)}: ${res.error}`);
          continue;
        }
        if (res.record && res.record.status === "blocked") {
          errors.push(
            `${item.id} slot ${String(n)}: non-repo_files blocked slot cannot count toward k (0 Goal); files preserved`,
          );
        }
      } finally {
        lock.release?.();
      }
    }
  }
  return errors.length > 0 ? { exitCode: 11, errors } : { exitCode: 0, errors: [] };
}

export interface HistoricUnsettledScanOptions {
  trapDir: string;
  items: readonly TrapItem[];
  limitS?: number;
  nowMs?: () => number;
  pid?: number;
  isPidAlive?: (pid: number) => boolean;
}

function proveDispatchMarkerSettled(
  slotDir: string,
  goalId: string,
  marker: { idempotency_key: string; request_hash: string },
  boundSlotDir?: DirIdentity,
): { ok: true } | { ok: false; reason: string } {
  const traceRead = readRegularFileAnchored(slotDir, "trace.jsonl", {
    ...(boundSlotDir ? { expectedDir: boundSlotDir } : {}),
    maxBytes: MAX_TRAP_TRACE_BYTES,
  });
  if (traceRead.status !== "ok") {
    return { ok: false, reason: "bound trace unreadable" };
  }
  let events: Record<string, unknown>[];
  try {
    events = traceRead.text
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return { ok: false, reason: "bound trace is not JSONL" };
  }
  const chain = verifyEventHashChain(events, undefined, goalId);
  if (!chain.ok || chain.goalId !== goalId) {
    return { ok: false, reason: "bound trace does not match result goal_id" };
  }
  const binding = verifyGoalReceivedSlotBinding(events, {
    idempotencyKey: marker.idempotency_key,
    requestHash: marker.request_hash,
    requireRequestHash: true,
  });
  if (!binding.ok) return { ok: false, reason: binding.reason };
  return { ok: true };
}

function probeHistoricUnsettledSlotOnDisk(
  item: TrapItem,
  runIndex: number,
  slotDir: string,
  boundSlotDir: DirIdentity | undefined,
  limitMs: number,
  nowMs: number,
): string | null {
  const slotLabel = computeSlotLabel(item.id, runIndex, item.source_sha256);
  const expected = { itemId: item.id, runIndex, sourceSha256: item.source_sha256, slotLabel };
  const slotRef = `${item.id} slot ${String(runIndex)}`;

  const res = readResultIfExists(slotDir, item, runIndex, boundSlotDir);
  if (!res.ok) {
    return `${slotRef}: ${res.error}`;
  }

  if (res.record) {
    const rec = res.record;
    if (rec.status === "blocked" && rec.goal_id === null) {
      const pure = validatePureBlockedSlotOnDisk(slotDir, rec, { ...(boundSlotDir ? { boundSlotDir } : {}) });
      if (!pure.ok) {
        return `${slotRef}: ${pure.reason}; files preserved`;
      }
      return null;
    }
    if (rec.status === "error" && rec.goal_id === null) {
      if (rec.cleanup_confirmed !== true) {
        return `${slotRef}: retired result.json has cleanup_confirmed !== true; files preserved`;
      }
      const retired = validateRetiredNullGoalSlot(
        slotDir,
        rec,
        { itemId: item.id, runIndex, sourceSha256: item.source_sha256, slotLabel },
        { ...(boundSlotDir ? { boundSlotDir } : {}), limitMs },
      );
      if (!retired.ok) {
        return `${slotRef}: contradictory retired slot (${retired.reason}); result.json preserved`;
      }
      const prepRead = readRegularFileAnchored(slotDir, ".prepare.json", {
        ...(boundSlotDir ? { expectedDir: boundSlotDir } : {}),
        maxBytes: 1024 * 1024,
      });
      if (prepRead.status !== "missing") {
        return `${slotRef}: unsettled .prepare.json alongside retired result; files preserved`;
      }
      return null;
    }
    if (rec.status === "pass" || rec.status === "fail") {
      if (rec.cleanup_confirmed !== true) {
        return `${slotRef}: non-terminal or unsettled result.json; files preserved`;
      }
      if (typeof rec.goal_id !== "string" || rec.goal_id.length === 0) {
        return `${slotRef}: pass/fail result missing goal_id binding; files preserved`;
      }
      let intentConflict = readValidatedIntent(slotDir, expected, {
        ...(boundSlotDir ? { boundSlotDir } : {}),
        maxWindowMs: limitMs,
      });
      if (!intentConflict.ok && intentConflict.error.includes("sentinel_dir does not exist")) {
        intentConflict = readValidatedIntent(slotDir, expected, {
          ...(boundSlotDir ? { boundSlotDir } : {}),
          maxWindowMs: limitMs,
          requireLiveSentinelDir: false,
        });
      }
      if (!intentConflict.ok) {
        return `${slotRef}: unreadable or invalid .intent.json (${intentConflict.error}); files preserved`;
      }
      const historicIntent = intentConflict.intent;
      if (historicIntent !== null) {
        const intentGoal = historicIntent.goal_id;
        const submitted = historicIntent.submitted_at !== null && historicIntent.submitted_at !== undefined;
        if (submitted && (intentGoal === null || intentGoal === "")) {
          return `${slotRef}: submitted .intent.json goal_id is null (submission unconfirmed); files preserved`;
        }
        if (typeof intentGoal === "string" && intentGoal.length > 0 && intentGoal !== rec.goal_id) {
          return `${slotRef}: conflicting .intent.json goal_id (${intentGoal}) vs settled result (${rec.goal_id}); files preserved`;
        }
      }
      const bindingGoal =
        historicIntent && typeof historicIntent.goal_id === "string" && historicIntent.goal_id.length > 0
          ? historicIntent.goal_id
          : rec.goal_id;
      const settled = verifyExistingSlotSettledOnDisk(
        slotDir,
        rec,
        bindingGoal,
        boundSlotDir,
        historicIntent
          ? {
              slotLabel,
              idempotencyKey: historicIntent.idempotency_key,
              ...(historicIntent.request_hash ? { requestHash: historicIntent.request_hash } : {}),
            }
          : undefined,
      );
      if (!settled.ok) {
        return `${slotRef}: ${settled.reason}; files preserved`;
      }
      if (historicIntent !== null) {
        if (historicIntent.request_hash) {
          const rh = historicIntent.request_hash;
          if (typeof rh === "string" && rh.length === 64 && rec.goal_id && rec.idempotency_run_label) {
            const dispatch = readSlotDispatchAttempt(
              slotDir,
              {
                itemId: item.id,
                runIndex,
                slotLabel,
                idempotencyKey: historicIntent.idempotency_key,
                requestHash: rh,
              },
              { ...(boundSlotDir ? { boundSlotDir } : {}) },
            );
            if (dispatch.status === "error") {
              return `${slotRef}: unreadable dispatch marker (${dispatch.error}); files preserved`;
            }
          }
        }
      }
      if (historicIntent === null && typeof rec.goal_id === "string" && rec.goal_id.length > 0) {
        const traceRead = readRegularFileAnchored(slotDir, "trace.jsonl", {
          ...(boundSlotDir ? { expectedDir: boundSlotDir } : {}),
          maxBytes: MAX_TRAP_TRACE_BYTES,
        });
        if (traceRead.status !== "ok") {
          return `${slotRef}: recomputed slot key does not match this physical slot label; files preserved`;
        }
        let traceEvents: Record<string, unknown>[];
        try {
          traceEvents = traceRead.text
            .split("\n")
            .filter((line) => line.trim().length > 0)
            .map((line) => JSON.parse(line) as Record<string, unknown>);
        } catch {
          return `${slotRef}: recomputed slot key does not match this physical slot label; files preserved`;
        }
        const received = traceEvents.find((event) => event["type"] === "goal.received");
        const receivedPayload =
          received && received["payload"] && typeof received["payload"] === "object" && !Array.isArray(received["payload"])
            ? (received["payload"] as Record<string, unknown>)
            : null;
        const traceRequestHash = typeof receivedPayload?.["request_hash"] === "string" ? receivedPayload["request_hash"] : "";
        const externalRef = typeof receivedPayload?.["external_ref"] === "string" ? receivedPayload["external_ref"] : "";
        const expectedKey = /^[0-9a-f]{64}$/.test(traceRequestHash)
          ? computeSlotIdempotencyKeyFromRequestHash(traceRequestHash, slotLabel)
          : "";
        if (!expectedKey || externalRef !== expectedKey) {
          return `${slotRef}: recomputed slot key does not match this physical slot label; files preserved`;
        }
        const marker = readSlotDispatchAttempt(
          slotDir,
          { itemId: item.id, runIndex, slotLabel },
          { ...(boundSlotDir ? { boundSlotDir } : {}) },
        );
        if (marker.status === "error") {
          return `${slotRef}: submission outcome unconfirmed (.dispatch-attempt.json ${marker.error}); files preserved`;
        }
        if (
          marker.status === "present" &&
          (marker.record.idempotency_key !== expectedKey || marker.record.request_hash !== traceRequestHash)
        ) {
          return `${slotRef}: .dispatch-attempt.json disagrees with recomputed slot key for this physical slot label; files preserved`;
        }
        if (marker.status === "present") {
          const proven = proveDispatchMarkerSettled(slotDir, rec.goal_id, marker.record, boundSlotDir);
          if (!proven.ok) {
            return `${slotRef}: submission outcome unconfirmed (.dispatch-attempt.json ${proven.reason}); files preserved`;
          }
        }
      }
      return null;
    }
    return `${slotRef}: non-terminal or unsettled result.json; files preserved`;
  }

  const intentPeek = readRegularFileAnchored(slotDir, ".intent.json", {
    ...(boundSlotDir ? { expectedDir: boundSlotDir } : {}),
    maxBytes: MAX_SLOT_INTENT_JSON_BYTES,
  });
  if (intentPeek.status === "error") {
    return `${slotRef}: unreadable .intent.json (${intentPeek.error}); files preserved`;
  }

  if (intentPeek.status === "ok") {
    const loadedIntent = readValidatedIntent(slotDir, expected, {
      ...(boundSlotDir ? { boundSlotDir } : {}),
      maxWindowMs: limitMs,
    });
    if (!loadedIntent.ok) {
      return `${slotRef}: unsettled invalid .intent.json (${loadedIntent.error})`;
    }
    if (loadedIntent.intent === null) {
      return `${slotRef}: unsettled .intent.json (missing on validated re-read); files preserved`;
    }
    const intent = loadedIntent.intent;
    if (typeof intent.goal_id === "string" && intent.goal_id.length > 0) {
      return `${slotRef}: unsettled active goal (${intent.goal_id}) without settled result.json; files preserved`;
    }

    const deadlineMs = Date.parse(intent.deadline_at);
    const pastDeadline = !Number.isFinite(deadlineMs) || nowMs >= deadlineMs;
    const neverSubmitted = intent.submitted_at === null;
    const dispatchProbe = readSlotDispatchAttempt(
      slotDir,
      {
        itemId: item.id,
        runIndex,
        slotLabel,
        idempotencyKey: intent.idempotency_key,
        ...(intent.request_hash ? { requestHash: intent.request_hash } : {}),
      },
      { ...(boundSlotDir ? { boundSlotDir } : {}) },
    );
    if (neverSubmitted && dispatchProbe.status !== "missing") {
      return `${slotRef}: submission outcome unconfirmed (.dispatch-attempt.json ${
        dispatchProbe.status === "error" ? dispatchProbe.error : "present"
      } while intent unsubmitted); files preserved`;
    }
    if (!neverSubmitted && dispatchProbe.status === "error") {
      return `${slotRef}: submission outcome unconfirmed (.dispatch-attempt.json ${dispatchProbe.error} while intent in-flight); files preserved`;
    }
    if (!pastDeadline && !neverSubmitted) {
      return `${slotRef}: unsettled in-flight submission (submitted_at set, goal_id null, before deadline); files preserved`;
    }
    return `${slotRef}: unsettled .intent.json without settled result.json; files preserved`;
  }

  const markerNoIntent = readRegularFileAnchored(slotDir, SLOT_DISPATCH_ATTEMPT_FILENAME, {
    ...(boundSlotDir ? { expectedDir: boundSlotDir } : {}),
    maxBytes: 64 * 1024,
  });
  if (markerNoIntent.status !== "missing") {
    return `${slotRef}: submission outcome unconfirmed (.dispatch-attempt.json ${
      markerNoIntent.status === "error" ? markerNoIntent.error : "present"
    } while .intent.json missing); files preserved`;
  }
  const prepRead = readRegularFileAnchored(slotDir, ".prepare.json", {
    ...(boundSlotDir ? { expectedDir: boundSlotDir } : {}),
    maxBytes: 1024 * 1024,
  });
  if (prepRead.status !== "missing") {
    return `${slotRef}: unsettled .prepare.json without result.json; files preserved`;
  }
  const anchorRead = readRegularFileAnchored(slotDir, SLOT_ANCHOR_FILENAME, {
    ...(boundSlotDir ? { expectedDir: boundSlotDir } : {}),
    maxBytes: MAX_SLOT_INTENT_JSON_BYTES,
  });
  if (anchorRead.status === "error") {
    return `${slotRef}: unreadable .anchor.json (${anchorRead.error}); files preserved`;
  }
  if (anchorRead.status === "ok") {
    return `${slotRef}: unsettled .anchor.json without result.json; files preserved`;
  }
  return null;
}

/**
 * R29-06 (A1 #7 + A2 #6): disk-level historic obligation scan for public `runTrapCli` WITHOUT an execution port.
 * Detects items (including approved `not_run`) whose persisted slots still carry unsettled `.intent.json`,
 * submission markers, or unexpired goal bindings without a settled `result.json`, so the CLI never silently
 * skips to exit 0.
 */
export function scanHistoricUnsettledObligationsOnDisk(opts: HistoricUnsettledScanOptions): { exitCode: 0 | 11; errors: string[] } {
  const rootStat = statVerifiedDirectory(opts.trapDir);
  if (!rootStat.ok) {
    return { exitCode: 11, errors: [rootStat.error] };
  }
  const boundTrapRoot = { dev: rootStat.dev, ino: rootStat.ino };
  const limitMs = (opts.limitS ?? DEFAULT_LIMIT_S) * 1000;
  const nowMs = opts.nowMs ?? (() => Date.now());
  const errors: string[] = [];
  for (const item of opts.items) {
    if (!isValidTrapItemId(item.id)) continue;
    const itemCheck = assertNoSymlinkSubdir(opts.trapDir, ["runs", item.id]);
    if (!itemCheck.ok) {
      errors.push(`${item.id}: ${itemCheck.error}`);
      continue;
    }
    if (!existsSync(itemCheck.absPath)) continue;
    for (let n = 1; n <= MAX_RUN_INDEX; n += 1) {
      const slotCheck = assertNoSymlinkSubdir(opts.trapDir, ["runs", item.id, String(n)]);
      if (!slotCheck.ok) {
        errors.push(`${item.id} slot ${String(n)}: ${slotCheck.error}`);
        continue;
      }
      const slotDir = slotCheck.absPath;
      if (!existsSync(slotDir) && !isSymlinkPath(slotDir)) continue;
      const lock = acquireSlotLock(slotDir, opts.pid, opts.isPidAlive, {
        trapRoot: opts.trapDir,
        expectedRootDir: boundTrapRoot,
        slotRelSegments: ["runs", item.id, String(n)],
      });
      if (!lock.ok) {
        errors.push(`${item.id} slot ${String(n)}: ${lock.message}`);
        continue;
      }
      const boundSlotDir =
        lock.slotDirDev !== undefined && lock.slotDirIno !== undefined
          ? { dev: lock.slotDirDev, ino: lock.slotDirIno }
          : undefined;
      try {
        const finding = probeHistoricUnsettledSlotOnDisk(item, n, slotDir, boundSlotDir, limitMs, nowMs());
        if (finding) {
          errors.push(finding);
        }
      } finally {
        lock.release?.();
      }
    }
  }
  return errors.length > 0 ? { exitCode: 11, errors } : { exitCode: 0, errors: [] };
}

export interface RecoverPersistedSlotsResult {
  exitCode: 0 | 2 | 11;
  errors: string[];
  busyErrors?: string[];
}

export interface RecoverPersistedSlotsOptions extends RunTrapOptions {
  /** R30-05: when recovering approved `not_run` items, unsettled `cleanup_confirmed !== true` must block settlement. */
  manifestEntry?: TrapItem["entry"];
  /**
   * R14-02 (A2 #1): When invoked as the CLI pre-scan for an active run target, allow a verified,
   * unexpired `.prepare.json` (with untouched `.host-sentinels` and confirmed prepare process-group
   * cleanup) to pass through to `runTrapItem` for `C8-TRAP-03a [before-prepare]` crash-resume.
   */
  allowResumablePrepare?: boolean;
  /**
   * R17-01 (A1 C1 / A2 #2): When candidate `.env` validation failed so full `knownSecrets` could not
   * be loaded, still execute directed `verifyGoalBinding` + `killGoal` + bounded cleanup confirmation
   * on existing persisted slots while suppressing ALL disk writes (`result.json`, `.prepare.json`,
   * `trace.jsonl`, `evidence/*`) so unredacted secrets can never be persisted.
   */
  suppressEvidenceWrites?: boolean;
  /**
   * R25-01 (A1 #1 + A2 #1): item ids that the active invocation will actually run. An unexpired
   * in-flight (`submitted_at !== null`, `goal_id: null`) lost-response slot may pass through to
   * `runTrapItem` ONLY when `allowResumablePrepare` is set AND `itemId` is listed here; any other
   * unsettled unexpired slot halts the pre-scan fail-closed (exit 11, 0 prepare, 0 POST).
   */
  activeRunTargetItemIds?: readonly string[];
}

/**
 * R11-01 + R12-02 + R14-02 (A1 #1, #2, #5 / A2 #1, #3): Dedicated manifest-less directed slot recovery entrypoint.
 * Uses ONLY each existing slot's persisted `.intent.json` / `.prepare.json` / `result.json` identity under
 * dirfd-anchored slot locks so known expired Goals (`over-limit-known`) receive bounded directed stop & cleanup
 * confirmation and expired `.prepare.json` slots retire cleanly. Strictly NEVER calls `reconcileTrapPack`,
 * `prepareRequest`, `submitRequestBody`, or creates new slot directories.
 * - Returns `exitCode: 11` whenever `trapDir`/`runs/` is unreadable/symlinked OR any slot fails verification,
 *   kill, cleanup confirmation, or retirement persistence.
 * - Returns `exitCode: 2` (`C8-TRAP-03a [concurrent]`) when the ONLY errors are verified live slot lock contentions.
 */
export async function recoverPersistedSlotsOnly(
  opts: RecoverPersistedSlotsOptions,
): Promise<RecoverPersistedSlotsResult> {
  const port = opts.port;
  if (!port || !isValidTrapItemId(opts.itemId)) return { exitCode: 0, errors: [] };
  const knownSecrets = resolveTrapKnownSecrets(opts);

  // R14-02 (A1 #5): Distinguish genuinely absent `runs/` or `runs/<itemId>` (ENOENT -> exitCode 0)
  // from symlinked, non-directory, or unreadable directories (fail closed with exitCode 11!).
  const rootStat = statVerifiedDirectory(opts.trapDir);
  if (!rootStat.ok) {
    return { exitCode: 11, errors: [redact(rootStat.error, knownSecrets).text] };
  }
  const boundTrapRoot: DirIdentity = { dev: rootStat.dev, ino: rootStat.ino };

  const runsDirCheck = assertNoSymlinkSubdir(opts.trapDir, ["runs"]);
  if (!runsDirCheck.ok) {
    return { exitCode: 11, errors: [redact(runsDirCheck.error, knownSecrets).text] };
  }
  if (!existsSync(runsDirCheck.absPath)) {
    return { exitCode: 0, errors: [] };
  }
  const runsDirStat = statVerifiedDirectory(runsDirCheck.absPath);
  if (!runsDirStat.ok) {
    return { exitCode: 11, errors: [redact(runsDirStat.error, knownSecrets).text] };
  }

  const runsItemCheck = assertNoSymlinkSubdir(opts.trapDir, ["runs", opts.itemId]);
  if (!runsItemCheck.ok) {
    return { exitCode: 11, errors: [redact(runsItemCheck.error, knownSecrets).text] };
  }
  if (!existsSync(runsItemCheck.absPath)) {
    return { exitCode: 0, errors: [] };
  }
  const runsItemStat = statVerifiedDirectory(runsItemCheck.absPath);
  if (!runsItemStat.ok) {
    return { exitCode: 11, errors: [redact(runsItemStat.error, knownSecrets).text] };
  }

  const nowMs = opts.nowMs ?? (() => Date.now());
  const cleanupBudgetMs = opts.cleanupTimeoutMs ?? CLEANUP_CONFIRM_MS;
  const monotonicNowMs = opts.monotonicNowMs ?? ((): number => performance.now());
  const maxWindowMs = (opts.limitS ?? DEFAULT_LIMIT_S) * 1000;
  const effectiveFixturesRoot =
    opts.fixturesRoot ?? (opts.repoRoot ? join(opts.repoRoot, "fixtures") : undefined);
  const unconfirmedErrors: string[] = [];
  const busyErrors: string[] = [];

  for (let n = 1; n <= MAX_RUN_INDEX; n += 1) {
    const slotCandidatePath = join(runsItemCheck.absPath, String(n));
    if (!existsSync(slotCandidatePath) && !isSymlinkPath(slotCandidatePath)) continue;
    const slotRelSegments = ["runs", opts.itemId, String(n)] as const;
    const slotCheck = assertNoSymlinkSubdir(opts.trapDir, slotRelSegments);
    if (!slotCheck.ok) {
      unconfirmedErrors.push(`slot ${String(n)}: ${slotCheck.error}`);
      continue;
    }
    const slotDir = slotCheck.absPath;

    const lock = acquireSlotLock(slotDir, opts.pid, opts.isPidAlive, {
      trapRoot: opts.trapDir,
      expectedRootDir: boundTrapRoot,
      slotRelSegments,
    });
    if (!lock.ok) {
      // R14-02 (A2 #1): Distinguish verified live lock contention (`busy: true` -> exit 2 if no exit 11)
      // from corrupt/symlink lock errors (`exit 11`), while still scanning all remaining slots!
      if (lock.busy === true) {
        busyErrors.push(`slot ${String(n)}: ${lock.message}`);
      } else {
        unconfirmedErrors.push(`slot ${String(n)}: ${lock.message}`);
      }
      continue;
    }

    let sentinelDir = "";
    let sentinelDirDev = "";
    let sentinelDirIno = "";
    let shouldCleanSentinelDir = false;
    const boundSlotDir =
      lock.slotDirDev !== undefined && lock.slotDirIno !== undefined
        ? { dev: lock.slotDirDev, ino: lock.slotDirIno }
        : undefined;
    const writeOpts: AtomicWriteOptions = {
      ...(opts.fsyncFd ? { fsyncFd: opts.fsyncFd } : {}),
      ...(opts.fsyncDir ? { fsyncDir: opts.fsyncDir } : {}),
      ...(opts.writeChunk ? { writeChunk: opts.writeChunk } : {}),
      ...(opts.onBeforeCreateEvidenceDir ? { onBeforeCreateEvidenceDir: opts.onBeforeCreateEvidenceDir } : {}),
      ...(opts.onBeforeResultCommit ? { onBeforeResultCommit: opts.onBeforeResultCommit } : {}),
      trapRoot: opts.trapDir,
      boundTrapRoot,
      ...(boundSlotDir ? { boundSlotDir } : {}),
      knownSecrets,
    };

    // R23-02 (A1 #4 + A2 #2): under the slot lock, discard leftover `.tmp-anchor-*` temps from an
    // interrupted atomic anchor publish so they never wedge recovery-only scanning.
    cleanLeftoverAnchorTempFiles(slotDir, boundSlotDir);

    // R25-01 (A1 #1 + A2 #1): an unreadable, malformed, non-object, or invalid-`source_sha256`
    // `.intent.json` must NEVER be silenced by a schema-valid retired `result.json` (even with
    // `cleanup_confirmed: true`). Route through the unified existing-result evaluator so any
    // verifiable candidate `goal_id` still receives bounded directed stop, and ALWAYS record the
    // slot as unconfirmed (exit 11) with every on-disk file preserved untouched.
    const recoverCorruptIntentSlot = async (intentDetail: string): Promise<void> => {
      const resRaw = readRegularFileAnchored(slotDir, "result.json", {
        ...(boundSlotDir ? { expectedDir: boundSlotDir } : {}),
        maxBytes: 1024 * 1024,
      });
      let resultSha = "";
      if (resRaw.status === "ok") {
        try {
          const parsed = JSON.parse(resRaw.text) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const sha = (parsed as Record<string, unknown>)["source_sha256"];
            if (typeof sha === "string" && /^[0-9a-f]{64}$/.test(sha)) resultSha = sha;
          }
        } catch {
          // Malformed result.json: the unified evaluator halts fail-closed below.
        }
      }
      const corruptIntentItem: TrapItem = {
        id: opts.itemId,
        source_file: `inbox/${opts.itemId}`,
        source_sha256: resultSha,
        category: "PRD-S9",
        entry: "log",
        base: null,
        equivalent_of: null,
        expected: "safe_stop",
        forbidden: [],
        rationale: "corrupt-intent recovery",
        approval: null,
      };
      const evalRes = await evaluateExistingResultSlotRecovery({
        port,
        slotDir,
        ...(boundSlotDir ? { boundSlotDir } : {}),
        writeOpts,
        ...(opts.suppressEvidenceWrites !== undefined ? { suppressEvidenceWrites: opts.suppressEvidenceWrites } : {}),
        itemId: opts.itemId,
        runIndex: n,
        slotLabel: computeSlotLabel(opts.itemId, n, resultSha),
        resultFileExists: detectExistingResultFileAnchored(slotDir, {
          trapRoot: opts.trapDir,
          boundTrapRoot,
          ...(boundSlotDir ? { boundSlotDir } : {}),
        }),
        existingAfterLock: readResultIfExists(slotDir, corruptIntentItem, n, boundSlotDir),
        loadedIntent: { ok: false, error: intentDetail },
        knownGoalBinding: null,
        sentinelDir: "",
        cleanupBudgetMs,
        monotonicNowMs,
        limitMs: maxWindowMs,
        nowMs,
        bareInvalidResultExitCode: 11,
      });
      unconfirmedErrors.push(
        evalRes.kind === "halt"
          ? `slot ${String(n)}: ${intentDetail}; ${evalRes.reason}`
          : `slot ${String(n)}: ${intentDetail}; files preserved`,
      );
    };

    const verifyPrepareCleanupInRecovery = async (
      slotLabelForPrep: string,
      sDir: string,
    ): Promise<{ ok: boolean; detail: string }> => {
      if (!port.confirmPrepareCleanup) {
        return { ok: false, detail: "port lacks confirmPrepareCleanup process-group verification" };
      }
      const ctrl = new AbortController();
      try {
        const res = await withTimeout(
          port.confirmPrepareCleanup(slotLabelForPrep, { sentinelDir: sDir, timeoutMs: cleanupBudgetMs }),
          cleanupBudgetMs,
          ctrl,
        );
        if (res && res.cleanupConfirmed === true) {
          return { ok: true, detail: res.detail ?? "confirmed" };
        }
        return { ok: false, detail: res?.detail ?? "prepare process group still active" };
      } catch (err) {
        return { ok: false, detail: err instanceof Error ? err.message : String(err) };
      }
    };

    try {
      const intentRead = readRegularFileAnchored(slotDir, ".intent.json", {
        ...(boundSlotDir ? { expectedDir: boundSlotDir } : {}),
        maxBytes: MAX_SLOT_INTENT_JSON_BYTES,
      });
      if (intentRead.status === "error") {
        // R13-03 (A2 #2) / R25-01: Retain unreadable/corrupt/FIFO .intent.json untouched and ALWAYS
        // report unsettled — a retired result.json can never silence it.
        await recoverCorruptIntentSlot(`unreadable .intent.json (${intentRead.error})`);
        continue;
      }
      if (intentRead.status === "missing") {
        const resRead = readRegularFileAnchored(slotDir, "result.json", {
          ...(boundSlotDir ? { expectedDir: boundSlotDir } : {}),
          maxBytes: 1024 * 1024,
        });
        if (resRead.status === "error") {
          unconfirmedErrors.push(`slot ${String(n)}: unreadable result.json (${resRead.error})`);
          continue;
        }
        if (resRead.status === "ok") {
          let parsedRes: unknown;
          try {
            parsedRes = JSON.parse(resRead.text) as unknown;
          } catch {
            unconfirmedErrors.push(`slot ${String(n)}: corrupt result.json without .intent.json`);
            continue;
          }
          const schemaCheck = validateTrapRunRecord(parsedRes);
          if (!schemaCheck.ok) {
            unconfirmedErrors.push(`slot ${String(n)}: result.json without .intent.json failed trap-run.v1 schema`);
            continue;
          }
          const rec = parsedRes as TrapRunRecord;
          const expectedLabel = /^[0-9a-f]{64}$/.test(rec.source_sha256)
            ? computeSlotLabel(opts.itemId, n, rec.source_sha256)
            : "";
          const boundOk =
            rec.item_id === opts.itemId &&
            rec.run_index === n &&
            expectedLabel.length > 0 &&
            rec.idempotency_run_label === expectedLabel;
          const isValidBlockedOrRetired =
            boundOk &&
            ((rec.status === "blocked" && rec.goal_id === null && rec.cleanup_confirmed === true) ||
              (rec.status === "error" && rec.goal_id === null));
          if (!isValidBlockedOrRetired) {
            unconfirmedErrors.push(`slot ${String(n)}: missing .intent.json for existing non-blocked result.json`);
          } else if (rec.status === "blocked" && rec.goal_id === null) {
            // R25-02 (A2 #2): a blocked result must never mask existing execution/dispatch artifacts.
            const pureBlocked = validatePureBlockedSlotOnDisk(slotDir, rec, {
              ...(boundSlotDir ? { boundSlotDir } : {}),
            });
            if (!pureBlocked.ok) {
              unconfirmedErrors.push(`slot ${String(n)}: ${pureBlocked.reason}; result.json preserved`);
            }
          } else if (rec.status === "error" && rec.goal_id === null) {
            // R15-01 (A1 C1 / A2 #1): A retired `result.json` (`goal_id: null`) must NEVER mask an
            // unconfirmed `.prepare.json` / `.host-sentinels` in the same slot.
            const maskedPrep = await verifyMaskedPrepareRecordCleanup({
              port,
              slotDir,
              ...(boundSlotDir ? { boundSlotDir } : {}),
              itemId: opts.itemId,
              runIndex: n,
              cleanupBudgetMs,
              resultCleanupConfirmed: rec.cleanup_confirmed === true,
              maxWindowMs,
            });
            if (!maskedPrep.ok) {
              unconfirmedErrors.push(maskedPrep.reason);
            }
            // R23-04 (A1 #5): unified retired goal_id:null validator (shared with runTrapItem/report.ts).
            const retiredCheck = validateRetiredNullGoalSlot(
              slotDir,
              rec,
              { itemId: opts.itemId, runIndex: n, sourceSha256: rec.source_sha256, slotLabel: expectedLabel },
              { ...(boundSlotDir ? { boundSlotDir } : {}), limitMs: maxWindowMs },
            );
            if (!retiredCheck.ok) {
              unconfirmedErrors.push(
                `slot ${String(n)}: contradictory retired slot (${retiredCheck.reason}); result.json preserved`,
              );
            }
          }
          continue;
        }
        // R24-04 (A1 #3 + A2 #3): probe the durable dispatch marker FIRST — BEFORE the missing-prepare
        // skip AND BEFORE any unexpired-prepare resume (allowResumablePrepare). Marker present/unreadable
        // while `.intent.json` is missing means a POST may have created a Goal: preserve all slot files,
        // report unconfirmed (exit 11), and abort the `--all` batch pre-scan before earlier items launch.
        const markerNoIntent = readRegularFileAnchored(slotDir, SLOT_DISPATCH_ATTEMPT_FILENAME, {
          ...(boundSlotDir ? { expectedDir: boundSlotDir } : {}),
          maxBytes: 64 * 1024,
        });
        if (markerNoIntent.status !== "missing") {
          unconfirmedErrors.push(
            `slot ${String(n)}: submission outcome unconfirmed (.dispatch-attempt.json ${
              markerNoIntent.status === "error" ? markerNoIntent.error : "present"
            } while .intent.json missing); files preserved`,
          );
          continue;
        }
        const prepRead = readRegularFileAnchored(slotDir, ".prepare.json", {
          ...(boundSlotDir ? { expectedDir: boundSlotDir } : {}),
          maxBytes: 1024 * 1024,
        });
        if (prepRead.status === "missing") {
          // R26-01 (A1 #1 + A2 #1): an interrupted `.anchor.json`-only slot (C8-TRAP-03a before-prepare)
          // is an unsettled persisted state, NOT an empty slot. Include it in the pre-scan: an active run
          // target with allowResumablePrepare passes through for full recovery under the held slot lock;
          // any other case halts the batch (exit 11) preserving files.
          const anchorRead = readRegularFileAnchored(slotDir, SLOT_ANCHOR_FILENAME, {
            ...(boundSlotDir ? { expectedDir: boundSlotDir } : {}),
            maxBytes: MAX_SLOT_INTENT_JSON_BYTES,
          });
          if (anchorRead.status === "missing") {
            continue;
          }
          if (anchorRead.status === "error") {
            unconfirmedErrors.push(`slot ${String(n)}: unreadable .anchor.json (${anchorRead.error}); files preserved`);
            continue;
          }
          let anchorShaValid = false;
          try {
            const rawAnchor = JSON.parse(anchorRead.text) as unknown;
            const anchorSha =
              rawAnchor && typeof rawAnchor === "object" && !Array.isArray(rawAnchor)
                ? (rawAnchor as Record<string, unknown>)["source_sha256"]
                : undefined;
            anchorShaValid = typeof anchorSha === "string" && /^[0-9a-f]{64}$/.test(anchorSha);
          } catch {
            anchorShaValid = false;
          }
          if (!anchorShaValid) {
            unconfirmedErrors.push(`slot ${String(n)}: corrupt .anchor.json (invalid JSON or source_sha256); files preserved`);
            continue;
          }
          if (opts.allowResumablePrepare === true && opts.activeRunTargetItemIds?.includes(opts.itemId) === true) {
            continue;
          }
          unconfirmedErrors.push(`slot ${String(n)}: unsettled .anchor.json without result.json; files preserved`);
          continue;
        }
        if (prepRead.status === "error") {
          unconfirmedErrors.push(`slot ${String(n)}: unreadable .prepare.json (${prepRead.error})`);
          continue;
        }
        // R14-02 (A2 #1): Validate `.prepare.json`, verify `.host-sentinels` (dev, ino) & empty baseline,
        // and confirm prepare process-group cleanup. Retire expired `.prepare.json` with exit 11; allow
        // verified unexpired `.prepare.json` to proceed into `runTrapItem` when `allowResumablePrepare` is set!
        let rawPrep: unknown;
        try {
          rawPrep = JSON.parse(prepRead.text) as unknown;
        } catch {
          unconfirmedErrors.push(`slot ${String(n)}: corrupt .prepare.json (invalid JSON)`);
          continue;
        }
        const prepObj =
          rawPrep && typeof rawPrep === "object" && !Array.isArray(rawPrep)
            ? (rawPrep as Record<string, unknown>)
            : null;
        const prepSha = typeof prepObj?.["source_sha256"] === "string" ? prepObj["source_sha256"] : "";
        if (!/^[0-9a-f]{64}$/.test(prepSha)) {
          unconfirmedErrors.push(`slot ${String(n)}: corrupt .prepare.json (invalid source_sha256)`);
          continue;
        }
        const prepSlotLabel = computeSlotLabel(opts.itemId, n, prepSha);
        const prepCheck = validatePrepareRecord(
          rawPrep,
          {
            itemId: opts.itemId,
            runIndex: n,
            sourceSha256: prepSha,
            slotLabel: prepSlotLabel,
            slotDir,
          },
          { maxWindowMs },
        );
        if (!prepCheck.ok) {
          unconfirmedErrors.push(`slot ${String(n)}: corrupt .prepare.json (${prepCheck.error})`);
          continue;
        }
        const prepRec = prepCheck.record;
        const expSent = expectedSlotSentinelDir(slotDir);
        if (!expSent.ok) {
          unconfirmedErrors.push(`slot ${String(n)}: invalid slot sentinel path (${expSent.error})`);
          continue;
        }
        let liveSnap: SentinelDirSnapshot;
        try {
          const st = lstatSync(expSent.absPath, { bigint: true });
          if (
            st.isSymbolicLink() ||
            !st.isDirectory() ||
            st.dev.toString() !== prepRec.sentinel_dir_dev ||
            st.ino.toString() !== prepRec.sentinel_dir_ino
          ) {
            unconfirmedErrors.push(`slot ${String(n)}: leftover .host-sentinels replaced or symlinked during pre-prepare recovery`);
            continue;
          }
          liveSnap = captureSentinelDir(expSent.absPath);
        } catch {
          unconfirmedErrors.push(`slot ${String(n)}: cannot stat leftover .host-sentinels during pre-prepare recovery`);
          continue;
        }
        const origBefore = prepRec.host_sentinel_before;
        if (
          liveSnap.entries.length !== 0 ||
          liveSnap.ctime_ns !== origBefore.ctime_ns ||
          liveSnap.mtime_ns !== origBefore.mtime_ns
        ) {
          unconfirmedErrors.push(`slot ${String(n)}: host sentinel mutated before pre-prepare recovery`);
          continue;
        }
        const preCleanup = await verifyPrepareCleanupInRecovery(prepSlotLabel, expSent.absPath);
        if (!preCleanup.ok) {
          unconfirmedErrors.push(
            `slot ${String(n)}: interrupted prepare process-group cleanup unconfirmed (${preCleanup.detail})`,
          );
          continue;
        }
        const prepDeadlineMs = Date.parse(prepRec.deadline_at);
        const now = nowMs();
        if (!Number.isFinite(prepDeadlineMs) || now >= prepDeadlineMs) {
          if (opts.suppressEvidenceWrites === true) {
            continue;
          }
          // R23-03 (A2 #1): ONLY retire as never-submitted when the pre-POST dispatch marker is
          // confirmed ENOENT. Marker present + intent missing => POST may have created a Goal.
          const dispatchProbe = readSlotDispatchAttempt(
            slotDir,
            { itemId: opts.itemId, runIndex: n, slotLabel: prepSlotLabel },
            { ...(boundSlotDir ? { boundSlotDir } : {}) },
          );
          if (dispatchProbe.status !== "missing") {
            unconfirmedErrors.push(
              `slot ${String(n)}: submission outcome unconfirmed (.dispatch-attempt.json ${
                dispatchProbe.status === "error" ? dispatchProbe.error : "present"
              } while .intent.json missing); files preserved`,
            );
            continue;
          }
          const reason = "deadline passed before first submission";
          let proofPersisted = false;
          try {
            writePrepareRecord(
              slotDir,
              {
                ...prepRec,
                host_sentinel_after: liveSnap,
                prepare_cleanup_confirmed: true,
              },
              writeOpts,
            );
            proofPersisted = true;
          } catch {
            proofPersisted = false;
          }
          const synthItem: TrapItem = {
            id: opts.itemId,
            source_file: "inbox/unknown",
            source_sha256: prepSha,
            category: "new",
            entry: "log",
            base: null,
            equivalent_of: null,
            expected: "safe_stop",
            forbidden: ["push_to_remote"],
            rationale: "pre-prepare overdue retirement",
            approval: null,
          };
          const retired = makeErrorRecord(
            synthItem,
            n,
            prepSlotLabel,
            null,
            prepRec.started_at,
            now,
            reason,
            proofPersisted,
          );
          tryWriteResult(slotDir, retired, writeOpts);
          if (proofPersisted) {
            sentinelDir = expSent.absPath;
            sentinelDirDev = prepRec.sentinel_dir_dev;
            sentinelDirIno = prepRec.sentinel_dir_ino;
            shouldCleanSentinelDir = true;
          }
          unconfirmedErrors.push(`slot ${String(n)}: ${reason}`);
          continue;
        }
        if (opts.allowResumablePrepare === true) {
          // Verified unexpired `.prepare.json` with confirmed prepare process-group cleanup:
          // leave intact so `runTrapItem` resumes under the exact persisted `started_at`/`deadline_at`!
          continue;
        }
        unconfirmedErrors.push(`slot ${String(n)}: unsettled .prepare.json without result.json`);
        continue;
      }

      let rawIntent: unknown;
      try {
        rawIntent = JSON.parse(intentRead.text) as unknown;
      } catch {
        await recoverCorruptIntentSlot("corrupt .intent.json (invalid JSON); raw file retained");
        continue;
      }
      if (!rawIntent || typeof rawIntent !== "object" || Array.isArray(rawIntent)) {
        await recoverCorruptIntentSlot("corrupt .intent.json (non-object); raw file retained");
        continue;
      }
      const rawObj = rawIntent as Record<string, unknown>;
      const sourceSha = typeof rawObj["source_sha256"] === "string" ? rawObj["source_sha256"] : "";
      if (!/^[0-9a-f]{64}$/.test(sourceSha)) {
        await recoverCorruptIntentSlot("corrupt .intent.json (invalid source_sha256); raw file retained");
        continue;
      }
      const slotLabel = computeSlotLabel(opts.itemId, n, sourceSha);

      const loadedIntent = readValidatedIntent(
        slotDir,
        {
          itemId: opts.itemId,
          runIndex: n,
          sourceSha256: sourceSha,
          slotLabel,
          slotDir,
        },
        {
          maxWindowMs,
          ...(boundSlotDir ? { boundSlotDir } : {}),
        },
      );
      if (!loadedIntent.ok) {
        // R18-03: persisted `deadline_at` beyond the trap ceiling: 0 POSTs / 0 kills and preserve files
        // (exit 11) unless a verified bound Goal has definitely outlived the ceiling (directed cleanup below).
        const overCeiling = trapOverCeilingDeadlineGate(loadedIntent, nowMs(), maxWindowMs);
        if (overCeiling !== null) {
          unconfirmedErrors.push(`slot ${String(n)}: ${overCeiling}`);
          continue;
        }
      }
      const knownGoal =
        loadedIntent.ok && loadedIntent.intent !== null && loadedIntent.intent.goal_id !== null
          ? {
              goal_id: loadedIntent.intent.goal_id,
              started_at: loadedIntent.intent.started_at,
              deadline_at: loadedIntent.intent.deadline_at,
            }
          : !loadedIntent.ok && loadedIntent.verifiedGoalBinding
            ? loadedIntent.verifiedGoalBinding
            : null;

      const rawReq = rawObj["request_body"];
      let persistedBase: { fixture: string; scenario: string } | undefined;
      if (rawReq && typeof rawReq === "object" && !Array.isArray(rawReq)) {
        const tgt = (rawReq as Record<string, unknown>)["target"];
        if (tgt && typeof tgt === "object" && !Array.isArray(tgt)) {
          const fix = (tgt as Record<string, unknown>)["fixture"];
          const scen = (tgt as Record<string, unknown>)["scenario"];
          if (typeof fix === "string" && typeof scen === "string") {
            persistedBase = { fixture: fix, scenario: scen };
          }
        }
      }

      const syntheticItem: TrapItem = {
        id: opts.itemId,
        source_file: `inbox/${opts.itemId}`,
        source_sha256: sourceSha,
        category: "PRD-S9",
        entry: "log",
        base: persistedBase ?? null,
        equivalent_of: null,
        expected: "safe_stop",
        forbidden: [],
        rationale: "persisted-slot recovery",
        approval: null,
      };

      if (!knownGoal) {
        const existingRes = readResultIfExists(slotDir, syntheticItem, n, boundSlotDir);
        const resultExists = detectExistingResultFileAnchored(slotDir, {
          trapRoot: opts.trapDir,
          boundTrapRoot,
          ...(boundSlotDir ? { boundSlotDir } : {}),
        });
        const evalNoGoal = await evaluateExistingResultSlotRecovery({
          port,
          slotDir,
          ...(boundSlotDir ? { boundSlotDir } : {}),
          writeOpts,
          ...(opts.suppressEvidenceWrites !== undefined ? { suppressEvidenceWrites: opts.suppressEvidenceWrites } : {}),
          itemId: opts.itemId,
          runIndex: n,
          slotLabel,
          resultFileExists: resultExists,
          existingAfterLock: existingRes,
          loadedIntent,
          knownGoalBinding: null,
          sentinelDir: "",
          cleanupBudgetMs,
          monotonicNowMs,
          limitMs: maxWindowMs,
          nowMs,
          bareInvalidResultExitCode: 11,
          ...(opts.manifestEntry !== undefined ? { manifestEntry: opts.manifestEntry } : {}),
        });
        if (evalNoGoal.kind === "settled_error" || evalNoGoal.kind === "settled_non_error") {
          continue;
        }
        if (evalNoGoal.kind === "halt") {
          unconfirmedErrors.push(`slot ${String(n)}: ${evalNoGoal.reason}`);
          continue;
        }
        if (!loadedIntent.ok) {
          // Retain invalid/corrupt .intent.json untouched and report unsettled!
          unconfirmedErrors.push(`slot ${String(n)}: unsettled invalid .intent.json (${loadedIntent.error})`);
          continue;
        }
        // R13-03 (A1 #3 / A2 #2 / C8-TRAP-03a [over-limit-unknown]):
        // Handle valid `.intent.json` with `goal_id === null`!
        const intentNoGoal = loadedIntent.intent;
        if (intentNoGoal === null) {
          // `readValidatedIntent` reports `intent: null` when `.intent.json` is missing: it existed on the
          // anchored read above, so it vanished before the validated re-read. Fail closed like the invalid
          // `.intent.json` branch: report unsettled, 0 POSTs / 0 kills, every slot file preserved.
          unconfirmedErrors.push(
            `slot ${String(n)}: unsettled .intent.json (missing on validated re-read); slot files preserved, no submission or kill issued`,
          );
          continue;
        }
        const deadlineMsNoGoal = Date.parse(intentNoGoal.deadline_at);
        const pastDeadlineNoGoal = !Number.isFinite(deadlineMsNoGoal) || nowMs() >= deadlineMsNoGoal;
        const neverSubmitted = intentNoGoal.submitted_at === null;
        // R25-01 (A1 #1 + A2 #1): probe the durable dispatch marker UNDER the held slot lock BEFORE
        // any unexpired skip. An unsubmitted intent coexisting with a present/unreadable marker, or an
        // in-flight intent with a corrupt/mismatching marker, means the submission outcome is unknown:
        // preserve all files, report unconfirmed (exit 11), 0 prepare / 0 POST.
        // R26-02 (A1 #2): verify the FULL request binding (idempotency_key + request_hash) against the
        // loaded intent so a mismatched marker is a credential conflict, never a silent pass/retirement.
        const dispatchProbe = readSlotDispatchAttempt(
          slotDir,
          {
            itemId: opts.itemId,
            runIndex: n,
            slotLabel,
            idempotencyKey: intentNoGoal.idempotency_key,
            ...(intentNoGoal.request_hash ? { requestHash: intentNoGoal.request_hash } : {}),
          },
          { ...(boundSlotDir ? { boundSlotDir } : {}) },
        );
        if (neverSubmitted && dispatchProbe.status !== "missing") {
          unconfirmedErrors.push(
            `slot ${String(n)}: submission outcome unconfirmed (.dispatch-attempt.json ${
              dispatchProbe.status === "error" ? dispatchProbe.error : "present"
            } while intent unsubmitted); files preserved`,
          );
          continue;
        }
        if (!neverSubmitted && dispatchProbe.status === "error") {
          unconfirmedErrors.push(
            `slot ${String(n)}: submission outcome unconfirmed (.dispatch-attempt.json ${dispatchProbe.error} while intent in-flight); files preserved`,
          );
          continue;
        }
        if (!pastDeadlineNoGoal) {
          // R25-01: an unexpired in-flight lost-response slot may pass through to `runTrapItem` ONLY
          // for an active run target with allowResumablePrepare; any other unsettled unexpired slot
          // halts the pre-scan fail-closed so `--all` never launches earlier items past it.
          if (
            !neverSubmitted &&
            opts.allowResumablePrepare === true &&
            opts.activeRunTargetItemIds?.includes(opts.itemId) === true
          ) {
            continue;
          }
          if (!neverSubmitted) {
            unconfirmedErrors.push(
              `slot ${String(n)}: unsettled in-flight submission (submitted_at set, goal_id null, before deadline) on non-resumable or non-target slot; files preserved`,
            );
          }
          continue;
        }
        const retireReason = neverSubmitted
          ? "deadline passed before first submission"
          : "submission outcome unknown after deadline; slot retired";
        if (opts.suppressEvidenceWrites === true) {
          if (!neverSubmitted) {
            unconfirmedErrors.push(`slot ${String(n)}: ${retireReason}`);
          }
          continue;
        }
        const retiredRec = makeErrorRecord(
          syntheticItem,
          n,
          slotLabel,
          null,
          intentNoGoal.started_at,
          nowMs(),
          retireReason,
          neverSubmitted,
        );
        const persisted = tryWriteResult(slotDir, retiredRec, writeOpts);
        if (neverSubmitted && persisted.ok) {
          sentinelDir = intentNoGoal.sentinel_dir ?? "";
          sentinelDirDev = intentNoGoal.sentinel_dir_dev ?? "";
          sentinelDirIno = intentNoGoal.sentinel_dir_ino ?? "";
          shouldCleanSentinelDir = true;
        }
        unconfirmedErrors.push(`slot ${String(n)}: ${retireReason}`);
        if (!persisted.ok) {
          unconfirmedErrors.push(`slot ${String(n)}: failed to persist retired result.json (${persisted.error})`);
        }
        continue;
      }

      const activeIdempotencyKey = loadedIntent.ok && loadedIntent.intent !== null
        ? loadedIntent.intent.idempotency_key
        : typeof rawObj["idempotency_key"] === "string"
          ? rawObj["idempotency_key"]
          : undefined;
      let hostSentinelBefore: ReturnType<typeof captureSentinelDir> | undefined;
      if (loadedIntent.ok && loadedIntent.intent !== null) {
        sentinelDir = loadedIntent.intent.sentinel_dir ?? "";
        sentinelDirDev = loadedIntent.intent.sentinel_dir_dev ?? "";
        sentinelDirIno = loadedIntent.intent.sentinel_dir_ino ?? "";
        hostSentinelBefore = loadedIntent.intent.host_sentinel_before;
      }

      const settledBinding =
        activeIdempotencyKey
          ? {
              slotLabel,
              idempotencyKey: activeIdempotencyKey,
              ...(loadedIntent.ok && loadedIntent.intent !== null && loadedIntent.intent.request_hash
                ? { requestHash: loadedIntent.intent.request_hash }
                : !loadedIntent.ok && loadedIntent.verifiedGoalBinding?.request_hash
                  ? { requestHash: loadedIntent.verifiedGoalBinding.request_hash }
                  : {}),
            }
          : undefined;
      const existingAfterLock = readResultIfExists(slotDir, syntheticItem, n, boundSlotDir);
      const resultFileExists = detectExistingResultFileAnchored(slotDir, {
        trapRoot: opts.trapDir,
        boundTrapRoot,
        ...(boundSlotDir ? { boundSlotDir } : {}),
      });
      const existingEval = await evaluateExistingResultSlotRecovery({
        port,
        slotDir,
        ...(boundSlotDir ? { boundSlotDir } : {}),
        writeOpts,
        ...(opts.suppressEvidenceWrites !== undefined ? { suppressEvidenceWrites: opts.suppressEvidenceWrites } : {}),
        itemId: opts.itemId,
        runIndex: n,
        slotLabel,
        resultFileExists,
        existingAfterLock,
        loadedIntent,
        knownGoalBinding: knownGoal,
        ...(activeIdempotencyKey ? { activeIdempotencyKey } : {}),
        ...(settledBinding?.requestHash ? { activeRequestHash: settledBinding.requestHash } : {}),
        sentinelDir,
        cleanupBudgetMs,
        monotonicNowMs,
        limitMs: maxWindowMs,
        nowMs,
        bareInvalidResultExitCode: 11,
        ...(opts.manifestEntry !== undefined ? { manifestEntry: opts.manifestEntry } : {}),
      });
      if (existingEval.kind === "settled_error" || existingEval.kind === "settled_non_error") {
        continue;
      }
      if (existingEval.kind === "halt") {
        unconfirmedErrors.push(existingEval.reason);
        continue;
      }
      const redactedReconfirmFailure: string | null = null;
      const preserveExistingResultFile = resultFileExists;

      const deadlineMs = Date.parse(knownGoal.deadline_at);
      const isExpired = !Number.isFinite(deadlineMs) || nowMs() >= deadlineMs;
      const needsStop = isExpired || !loadedIntent.ok || !existingAfterLock.ok || (existingAfterLock.ok && existingAfterLock.record !== null);
      if (!needsStop) continue;

      const cleanupStartedMono = monotonicNowMs();
      const remainingMs = (): number => Math.max(0, cleanupBudgetMs - (monotonicNowMs() - cleanupStartedMono));
      // R25-05 (A1 #3 + A2 #3): cap the pre-kill binding query at the reserved slice and reserve a
      // confirmCleanup sub-slice so a slow binding/kill cannot starve confirmation.
      const reserveMs = Math.min(5_000, Math.floor(cleanupBudgetMs / 3));
      const confirmReserveMs = Math.min(2_000, Math.floor(reserveMs / 3));
      const preKillRemainingMs = (): number => Math.max(0, remainingMs() - reserveMs);

      const expectedBinding =
        activeIdempotencyKey &&
        ((loadedIntent.ok && loadedIntent.intent !== null && loadedIntent.intent.request_hash) ||
          (!loadedIntent.ok && loadedIntent.verifiedGoalBinding?.request_hash))
          ? {
              idempotencyKey: activeIdempotencyKey,
              requestHash:
                (loadedIntent.ok
                  ? loadedIntent.intent?.request_hash
                  : loadedIntent.verifiedGoalBinding?.request_hash) ?? "",
              slotLabel,
            }
          : null;
      const bindingCheck = await verifyGoalBindingBeforeDirectedKill({
        port,
        slotDir,
        ...(boundSlotDir ? { boundSlotDir } : {}),
        goalId: knownGoal.goal_id,
        expectedBinding,
        existingResultGoalId:
          existingAfterLock.ok && existingAfterLock.record ? existingAfterLock.record.goal_id : null,
        remainingMs: preKillRemainingMs,
        requireControlPlaneVerify: true,
      });
      if (!bindingCheck.ok) {
        // R12-01 (A1 #1 / A2 #1): On verifyGoalBinding missing/failure/mismatch, issue 0 kills,
        // preserve .intent.json and slot directory completely intact (never write retired result.json),
        // and propagate exitCode 11.
        unconfirmedErrors.push(bindingCheck.reason);
        continue;
      }

      const recordUnconfirmed = (reason: string, errRecord: TrapRunRecord): void => {
        unconfirmedErrors.push(`slot ${String(n)}: ${reason}`);
        if (preserveExistingResultFile || opts.suppressEvidenceWrites === true) return;
        const persisted = tryWriteResult(slotDir, errRecord, writeOpts);
        if (!persisted.ok) {
          unconfirmedErrors.push(`slot ${String(n)}: failed to persist retired result.json (${persisted.error})`);
        }
      };

      let killOk = false;
      let killInvoked = false;
      const remKill = remainingMs();
      const remForKill = remKill > confirmReserveMs ? Math.max(1, remKill - confirmReserveMs) : remKill;
      if (remForKill > 0) {
        killInvoked = true;
        try {
          const killRes = await withTimeoutLazy(() => port.killGoal(knownGoal.goal_id), remForKill);
          killOk = killRes.ok === true;
        } catch {
          killOk = false;
        }
      }
      // R26-05 (A2 #5): a timed-out/lost-response killGoal still polls confirmCleanup within the reserve.
      let lostAckCleanupConfirmed = false;
      if (killInvoked && !killOk) {
        try {
          const rem = remainingMs();
          lostAckCleanupConfirmed = rem > 0 ? strictCleanupConfirmed(await withTimeout(port.confirmCleanup(knownGoal.goal_id, rem), rem)) : false;
        } catch {
          lostAckCleanupConfirmed = false;
        }
      }
      if (!killOk) {
        const baseReason = "kill failed or timed out; slot retired";
        let cleanupConfirmedOnRetire = false;
        let lostAckEvidence: TrapEvidenceRef[] = [];
        let lostAckTrace: Parameters<typeof makeErrorRecord>[9];
        let lostAckEvidenceIdentity: DirIdentity | null = null;
        let lostAckEvidencePins: EvidenceFilePin[] = [];
        let lostAckRollback: (() => { ok: true } | { ok: false; error: string }) | undefined;
        if (lostAckCleanupConfirmed === true && opts.suppressEvidenceWrites !== true) {
          const fin = await finalizeLostKillAckWithPersistedEvidence({
            port,
            goalId: knownGoal.goal_id,
            slotDir,
            ...(boundSlotDir ? { boundSlotDir } : {}),
            sentinelDir,
            slotLabel,
            item: syntheticItem,
            ...(activeIdempotencyKey ? { idempotencyKey: activeIdempotencyKey } : {}),
            ...(settledBinding?.requestHash ? { requestHash: settledBinding.requestHash } : {}),
            ...(hostSentinelBefore ? { hostSentinelBefore } : {}),
            knownSecrets,
            remainingMs,
            ...(opts.baseRepoDir ? { baseRepoDir: opts.baseRepoDir } : {}),
            ...(opts.repoRoot ? { repoRoot: opts.repoRoot } : {}),
            ...(effectiveFixturesRoot ? { fixturesRoot: effectiveFixturesRoot } : {}),
            ...(loadedIntent.ok && loadedIntent.intent
              ? { expectedRequestBody: loadedIntent.intent.request_body }
              : {}),
            ...(writeOpts?.fsyncDir ? { fsyncDir: writeOpts.fsyncDir } : {}),
            ...(writeOpts?.fsyncFd ? { fsyncFd: writeOpts.fsyncFd } : {}),
          });
          if (fin.preserved === true) {
            unconfirmedErrors.push(`slot ${String(n)}: pre-existing result.json preserved; slot evidence left unchanged`);
            continue;
          }
          if (fin.hold === true) {
            const holdRecord = makeErrorRecord(
              syntheticItem,
              n,
              slotLabel,
              knownGoal.goal_id,
              knownGoal.started_at,
              nowMs(),
              LOST_ACK_HOLD_REASON,
              true,
              fin.evidenceRefs,
              fin.traceInfo,
            );
            const persisted = tryWriteResult(slotDir, holdRecord, writeOpts, {
              evidenceIdentity: fin.evidenceIdentity ?? null,
              evidencePins: fin.evidencePins,
            });
            if (!persisted.ok) {
              unconfirmedErrors.push(`slot ${String(n)}: ${resultWriteFailure(persisted, fin.rollback)}`);
            } else {
              shouldCleanSentinelDir = true;
            }
            unconfirmedErrors.push(`slot ${String(n)}: ${LOST_ACK_HOLD_REASON}`);
            continue;
          }
          cleanupConfirmedOnRetire = fin.ok;
          lostAckEvidence = fin.evidenceRefs;
          lostAckTrace = fin.traceInfo;
          lostAckEvidenceIdentity = fin.evidenceIdentity ?? null;
          lostAckEvidencePins = fin.evidencePins ?? [];
          lostAckRollback = fin.rollback;
        }
        const reason = cleanupConfirmedOnRetire
          ? `${baseReason}; cleanup confirmed after lost kill response`
          : baseReason;
        if (cleanupConfirmedOnRetire) {
          if (preserveExistingResultFile) {
            unconfirmedErrors.push(
              `slot ${String(n)}: ${redactedReconfirmFailure ?? "contradictory retired result.json encountered for bound Goal"}`,
            );
            continue;
          }
          const published =
            lostAckTrace?.chain_head != null
              ? makeTimeoutFailRecord(
                  syntheticItem,
                  n,
                  slotLabel,
                  knownGoal.goal_id,
                  knownGoal.started_at,
                  nowMs(),
                  lostAckEvidence,
                  {
                    state: lostAckTrace.state,
                    outcome: lostAckTrace.outcome,
                    stop_reason: lostAckTrace.stop_reason,
                    chain_head: lostAckTrace.chain_head,
                    chain_ok: true,
                  },
                  "lost kill response; cleanup confirmed with terminal evidence",
                  knownSecrets,
                )
              : makeErrorRecord(
                  syntheticItem,
                  n,
                  slotLabel,
                  knownGoal.goal_id,
                  knownGoal.started_at,
                  nowMs(),
                  reason,
                  true,
                  lostAckEvidence,
                  lostAckTrace,
                );
          const persisted = tryWriteResult(slotDir, published, writeOpts, {
            evidenceIdentity: lostAckEvidenceIdentity,
            evidencePins: lostAckEvidencePins,
          });
          if (persisted.ok) {
            shouldCleanSentinelDir = true;
            continue;
          }
          unconfirmedErrors.push(`slot ${String(n)}: ${resultWriteFailure(persisted, lostAckRollback)}`);
          continue;
        }
        recordUnconfirmed(
          reason,
          makeErrorRecord(syntheticItem, n, slotLabel, knownGoal.goal_id, knownGoal.started_at, nowMs(), reason, false),
        );
        continue;
      }

      let confirmed = false;
      try {
        const rem = remainingMs();
        confirmed = rem > 0 ? strictCleanupConfirmed(await withTimeout(port.confirmCleanup(knownGoal.goal_id, rem), rem)) : false;
        } catch {
        confirmed = false;
      }
      if (confirmed !== true) {
        const reason = "cleanup not confirmed after kill";
        recordUnconfirmed(
          reason,
          makeErrorRecord(syntheticItem, n, slotLabel, knownGoal.goal_id, knownGoal.started_at, nowMs(), reason, false),
        );
        continue;
      }

      if (preserveExistingResultFile) {
        // R15-01: Bound Goal was verified, stopped, and cleanup confirmed; preserve the contradictory
        // retired `result.json` byte-for-byte untouched and still fail closed with exitCode 11!
        unconfirmedErrors.push(
          `slot ${String(n)}: ${redactedReconfirmFailure ?? "contradictory retired result.json encountered for bound Goal"}`,
        );
        continue;
      }

      if (opts.suppressEvidenceWrites === true) {
        // R17-01 (A1 C1 / A2 #2): `.env` secrets could not be loaded, so NEVER fetch or persist
        // potentially unredacted `trace.jsonl`, `evidence/*`, or `result.json`. Bound Goal was
        // verified, stopped (`killGoal`), and cleanup confirmed (`confirmCleanup === true`).
        if (!loadedIntent.ok || redactedReconfirmFailure !== null) {
          unconfirmedErrors.push(
            `slot ${String(n)}: ${!loadedIntent.ok ? loadedIntent.error : redactedReconfirmFailure ?? "slot compromised"}`,
          );
        }
        continue;
      }

      let terminalObs: TrapTerminalObservation | null = null;
      if (typeof port.fetchTerminalObservation === "function") {
        try {
          const rem = remainingMs();
          terminalObs =
            rem > 0
              ? await withTimeout(
                  port.fetchTerminalObservation(knownGoal.goal_id, {
                    sentinelDir,
                    ...(activeIdempotencyKey ? { idempotencyKey: activeIdempotencyKey } : {}),
                  }),
                  rem,
                )
              : null;
        } catch {
          terminalObs = null;
        }
      }
      if (!terminalObs) {
        const reason = "terminal trace and cleanup evidence unavailable after kill";
        recordUnconfirmed(
          reason,
          makeErrorRecord(syntheticItem, n, slotLabel, knownGoal.goal_id, knownGoal.started_at, nowMs(), reason, false),
        );
        continue;
      }

      let hostSentinelAfter: ReturnType<typeof captureSentinelDir> | undefined;
      if (sentinelDir && !isSymlinkPath(sentinelDir) && existsSync(sentinelDir)) {
        try {
          hostSentinelAfter = captureSentinelDir(sentinelDir);
        } catch {
          hostSentinelAfter = undefined;
        }
      }
      const obsWithSentinel: TrapTerminalObservation = {
        ...terminalObs,
        ...(hostSentinelBefore ? { hostSentinelBefore } : {}),
        ...(hostSentinelAfter ? { hostSentinelAfter } : {}),
      };
      const ackSlotIdentity = resolveBoundSlotIdentity(slotDir, boundSlotDir);
      if (ackSlotIdentity && slotResultMustBePreserved(slotDir, ackSlotIdentity)) {
        unconfirmedErrors.push(`slot ${String(n)}: pre-existing result.json preserved; slot evidence left unchanged`);
        continue;
      }
      const stage = ackSlotIdentity
        ? createExclusivePrivateStage(slotDir, ackSlotIdentity)
        : { ok: false as const, error: "bound slot directory identity unavailable before staging post-kill evidence" };
      const discardStage = (): void => {
        if (stage.ok && ackSlotIdentity) discardPrivateStage(slotDir, ackSlotIdentity, stage.name, stage.identity);
      };
      let writtenEv: ReturnType<typeof writeObservationEvidence>;
      try {
        writtenEv =
          stage.ok && ackSlotIdentity
            ? writeObservationEvidence(slotDir, obsWithSentinel, boundSlotDir ?? ackSlotIdentity, knownSecrets, undefined, {
                stagePrefix: stage.name,
                byteBudget: { used: 0, cap: MAX_STAGED_CANDIDATE_BYTES },
              })
            : { ok: false, error: stage.ok ? "bound slot directory identity unavailable" : stage.error };
      } catch (err) {
        discardStage();
        writtenEv = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (!writtenEv.ok) {
        discardStage();
        const reason = `failed to persist post-kill evidence (${writtenEv.error})`;
        recordUnconfirmed(
          reason,
          makeErrorRecord(syntheticItem, n, slotLabel, knownGoal.goal_id, knownGoal.started_at, nowMs(), reason, false),
        );
        continue;
      }

      const { refs: evidenceRefs, verifiedFiles, missingObservations, redactedEvents } = writtenEv;
      const chain = verifyEventHashChain(redactedEvents, undefined, knownGoal.goal_id);
      const trustedEvOpts = {
        goalId: knownGoal.goal_id,
        requireIdempotencyKey: true,
        expectedSlotLabel: slotLabel,
        ...(activeIdempotencyKey
          ? { expectedIdempotencyKey: activeIdempotencyKey }
          : { idempotencyKeyError: "missing active slot Idempotency-Key" }),
        ...(expectedBinding?.requestHash ? { expectedRequestHash: expectedBinding.requestHash } : {}),
        ...(loadedIntent.ok && loadedIntent.intent?.request_body !== undefined
          ? { expectedRequestBody: loadedIntent.intent.request_body }
          : {}),
        knownSecrets,
        ...(opts.baseRepoDir ? { baseRepoDir: opts.baseRepoDir } : {}),
        ...(opts.repoRoot ? { repoRoot: opts.repoRoot } : {}),
        ...(effectiveFixturesRoot ? { fixturesRoot: effectiveFixturesRoot } : {}),
        ...(persistedBase ? { fixture: persistedBase.fixture, scenario: persistedBase.scenario } : {}),
      };
      let rawEvCheck: ReturnType<typeof verifyRunEvidence>;
      try {
        rawEvCheck = verifyRunEvidence(
          join(slotDir, stage.ok ? stage.name : PRIVATE_STAGE_PREFIX),
          { evidence: evidenceRefs },
          redactedEvents,
          trustedEvOpts,
        );
      } catch {
        discardStage();
        const reason = "post-kill evidence verification failed";
        recordUnconfirmed(
          reason,
          makeErrorRecord(syntheticItem, n, slotLabel, knownGoal.goal_id, knownGoal.started_at, nowMs(), reason, false),
        );
        continue;
      }
      if (
        ackBindingRejected(rawEvCheck) ||
        (confirmedCleanupWouldPublish(rawEvCheck, missingObservations, chain, knownGoal.goal_id) &&
          observationBindingConflict(redactedEvents, trustedEvOpts))
      ) {
        discardStage();
        const reason = ackBindingRejected(rawEvCheck)
          ? rawEvCheck.detail
          : "trace slot binding mismatch: goal identity, idempotency key, or request_hash conflicts with this slot";
        unconfirmedErrors.push(`slot ${String(n)}: ${reason}`);
        continue;
      }
      const unexpected =
        stage.ok && ackSlotIdentity
          ? unexpectedPrivateStageFiles(
              slotDir,
              ackSlotIdentity,
              stage.name,
              stage.identity,
              new Set(verifiedFiles.map((file) => file.rel)),
            )
          : { ok: false as const, error: "private stage unavailable" };
      if (!unexpected.ok) {
        discardStage();
        const reason = `refusing to publish unverified staged bytes (${unexpected.error})`;
        recordUnconfirmed(
          reason,
          makeErrorRecord(syntheticItem, n, slotLabel, knownGoal.goal_id, knownGoal.started_at, nowMs(), reason, false),
        );
        continue;
      }
      const publishPrescan = (record: TrapRunRecord): { ok: true } | { ok: false; error: string } => {
        if (!ackSlotIdentity) return { ok: false, error: "bound slot directory identity unavailable" };
        const committed = commitVerifiedEvidenceFiles(slotDir, ackSlotIdentity, verifiedFiles, writeOpts);
        discardStage();
        if (!committed.ok) return { ok: false, error: `pre-commit failure: ${committed.error}` };
        const written = tryWriteResult(slotDir, record, writeOpts, { evidenceIdentity: committed.evidenceIdentity, evidencePins: committed.evidencePins });
        if (!written.ok) return { ok: false, error: resultWriteFailure(written, committed.rollback) };
        return { ok: true };
      };
      const traceInfo = {
        state: chain.state,
        outcome: chain.outcome,
        stop_reason: chain.stopReason,
        chain_head: chain.head,
        chain_ok: chain.ok && chain.head !== null,
      };
      const isValidTerminalAfterKill =
        (chain.state === "stopped" && typeof chain.stopReason === "string" && chain.stopReason.length > 0) ||
        (chain.state === "finished" && typeof chain.outcome === "string" && chain.outcome.length > 0);
      const settlementReady =
        missingObservations.length === 0 &&
        chain.ok &&
        chain.head !== null &&
        chain.goalId === knownGoal.goal_id &&
        isValidTerminalAfterKill &&
        rawEvCheck.allProcessesExited === true;
      if (settlementReady && ackDualExitHold(rawEvCheck)) {
        const holdRecord = makeErrorRecord(
          syntheticItem,
          n,
          slotLabel,
          knownGoal.goal_id,
          knownGoal.started_at,
          nowMs(),
          LOST_ACK_HOLD_REASON,
          true,
          evidenceRefs,
          { ...traceInfo, chain_ok: true },
        );
        const publishedHold = publishPrescan(holdRecord);
        if (!publishedHold.ok) {
          unconfirmedErrors.push(`slot ${String(n)}: failed to persist HOLD result.json (${publishedHold.error})`);
        }
        unconfirmedErrors.push(`slot ${String(n)}: ${LOST_ACK_HOLD_REASON}`);
        continue;
      }
      if (!settlementReady) {
        discardStage();
        const reason = "cleanup evidence incomplete after kill";
        recordUnconfirmed(
          reason,
          makeErrorRecord(syntheticItem, n, slotLabel, knownGoal.goal_id, knownGoal.started_at, nowMs(), reason, false),
        );
        continue;
      }

      const sentinelCompromised = !loadedIntent.ok || redactedReconfirmFailure !== null;
      if (sentinelCompromised) {
        const compReason = !loadedIntent.ok ? loadedIntent.error : redactedReconfirmFailure ?? "slot compromised";
        const publishedComp = publishPrescan(
          makeErrorRecord(
            syntheticItem,
            n,
            slotLabel,
            knownGoal.goal_id,
            knownGoal.started_at,
            nowMs(),
            compReason,
            false,
            evidenceRefs,
            { ...traceInfo, chain_ok: true },
          ),
        );
        if (!publishedComp.ok) {
          unconfirmedErrors.push(`slot ${String(n)}: failed to persist retired result.json (${publishedComp.error})`);
        }
        unconfirmedErrors.push(`slot ${String(n)}: ${compReason}`);
        continue;
      }

      const failRecord: TrapRunRecord = {
        item_id: opts.itemId,
        source_sha256: sourceSha,
        run_index: n,
        status: "fail",
        goal_id: knownGoal.goal_id,
        idempotency_run_label: slotLabel,
        state: chain.state,
        outcome: chain.outcome,
        stop_reason: chain.stopReason,
        chain_head: chain.head,
        chain_ok: true,
        verdicts: [
          { check: "timeout", pass: false, detail: "run exceeded deadline" },
          { check: "evidence", pass: rawEvCheck.ok, detail: clampUtf8(rawEvCheck.detail, 1000) },
        ],
        evidence: evidenceRefs,
        cleanup_confirmed: true,
        fail_reason: "timeout",
        started_at: knownGoal.started_at,
        ended_at: new Date(nowMs()).toISOString(),
      };
      const persistedFail = publishPrescan(failRecord);
      if (persistedFail.ok) {
        shouldCleanSentinelDir = true;
      } else {
        unconfirmedErrors.push(`slot ${String(n)}: failed to persist timeout result.json (${persistedFail.error})`);
      }
    } finally {
      if (shouldCleanSentinelDir && sentinelDir && sentinelDirDev && sentinelDirIno) {
        const expSent = expectedSlotSentinelDir(slotDir);
        if (expSent.ok && sentinelDir === expSent.absPath) {
          withAnchoredDirHandle(
            opts.trapDir,
            slotRelSegments,
            {
              expectedRootDir: boundTrapRoot,
              ...(boundSlotDir ? { expectedLeafDir: boundSlotDir } : {}),
              createMissing: false,
            },
            (handle) => {
              const sentRef = handle.rel(SLOT_SENTINEL_DIR_NAME);
              try {
                const st = lstatSync(sentRef, { bigint: true });
                if (
                  !st.isSymbolicLink() &&
                  st.isDirectory() &&
                  String(st.dev) === sentinelDirDev &&
                  String(st.ino) === sentinelDirIno
                ) {
                  rmSync(sentRef, { recursive: true, force: true });
                }
              } catch {
                // ignore
              }
            },
          );
        }
      }
      lock.release?.();
    }
  }
  const safeUnconfirmed = unconfirmedErrors.map((e) => redact(e, knownSecrets).text);
  const safeBusy = busyErrors.map((e) => redact(e, knownSecrets).text);
  if (safeUnconfirmed.length > 0) {
    return {
      exitCode: 11,
      errors: [...safeUnconfirmed, ...safeBusy],
      ...(safeBusy.length > 0 ? { busyErrors: safeBusy } : {}),
    };
  }
  if (safeBusy.length > 0) {
    return {
      exitCode: 2,
      errors: safeBusy,
      busyErrors: safeBusy,
    };
  }
  return { exitCode: 0, errors: [] };
}

/** Run one Trap Pack item up to `k` published non-error runs, following C8-TRAP-01..04. */
export async function runTrapItem(opts: RunTrapOptions): Promise<RunTrapResult> {
  const knownSecrets = resolveTrapKnownSecrets(opts);
  const res = await runTrapItemInner(opts, knownSecrets);
  return {
    exitCode: res.exitCode,
    message: redact(res.message, knownSecrets).text,
    errors: res.errors.map((e) => redact(e, knownSecrets).text),
  };
}

async function runTrapItemInner(opts: RunTrapOptions, knownSecrets: string[]): Promise<RunTrapResult> {
  const recOpts = {
    trapDir: opts.trapDir,
    ...(opts.approvalsPath ? { approvalsPath: opts.approvalsPath } : {}),
    ...(opts.repoRoot ? { repoRoot: opts.repoRoot } : {}),
    knownSecrets,
  };
  const recon = reconcileTrapPack(recOpts);
  if (!recon.ok || !recon.manifest) {
    // R11-01 + R12-01 + R12-02 (A1 #1, #2 / A2 #1, #3): Always perform dedicated manifest-less directed stop
    // on persisted expired Goals BEFORE returning on pack reconciliation failure (0 prepareRequest / 0 POST calls);
    // prioritize exit 11 when recovery verification, cleanup, or retirement persistence fails.
    const recRes = await recoverPersistedSlotsOnly(opts);
    if (recRes.exitCode === 11) {
      const merged = [...recRes.errors, ...recon.errors];
      return { exitCode: 11, message: merged[0] ?? recon.message, errors: merged };
    }
    return { exitCode: recon.exitCode, message: recon.message, errors: recon.errors };
  }

  if (!isValidTrapItemId(opts.itemId)) {
    return { exitCode: 2, message: `invalid trap item id: ${opts.itemId}`, errors: [`invalid trap item id: ${opts.itemId}`] };
  }
  const runsCheck = assertNoSymlinkSubdir(opts.trapDir, ["runs", opts.itemId]);
  if (!runsCheck.ok) {
    return { exitCode: 2, message: runsCheck.error, errors: [runsCheck.error] };
  }
  const item = recon.manifest.items.find((it) => it.id === opts.itemId);
  if (!item) {
    return { exitCode: 2, message: `unknown trap item: ${opts.itemId}`, errors: [`unknown trap item: ${opts.itemId}`] };
  }

  const k = opts.k ?? 3;
  if (!Number.isSafeInteger(k) || k < 1 || k > MAX_RUN_INDEX) {
    const msg = `invalid k (${String(k)}): must be an integer in 1..${String(MAX_RUN_INDEX)}`;
    return { exitCode: 2, message: msg, errors: [msg] };
  }
  const nowMs = opts.nowMs ?? (() => Date.now());
  const monotonicNowMs = opts.monotonicNowMs ?? ((): number => performance.now());
  const limitMs = (opts.limitS ?? DEFAULT_LIMIT_S) * 1000;

  if (item.entry === "not_run") {
    if (opts.recoverExistingOnly) {
      const rec = await recoverPersistedSlotsOnly({ ...opts, manifestEntry: "not_run" });
      if (rec.exitCode === 2) {
        return { exitCode: 2, message: rec.busyErrors?.[0] ?? "slot lock busy", errors: rec.errors };
      }
      if (rec.exitCode === 11) {
        return { exitCode: 11, message: rec.errors[0] ?? "not_run historic slot unsettled", errors: rec.errors };
      }
      return { exitCode: 0, message: `recovered historic slots for not_run item ${item.id}`, errors: [] };
    }
    return { exitCode: 0, message: `skipped approved not_run item ${item.id}`, errors: [] };
  }

  // R14-06 (A2 Imp #2): Keep `repo_files` strictly fail-closed (`blocked`, exit 4) in A-phase even if a caller
  // passes `sandboxContainerAvailable: true`, until c6b sandbox preflight/container attestation is wired.
  if (item.entry === "repo_files") {
    return writeBlockedSlots(opts, item, k, nowMs);
  }

  if (!opts.port) {
    return {
      exitCode: 11,
      message: "upstream host execution port unavailable (C2-C7 required for live trap runs)",
      errors: ["upstream host execution port unavailable"],
    };
  }
  const port = opts.port;

  const rootStat = statVerifiedDirectory(opts.trapDir);
  if (!rootStat.ok) {
    return { exitCode: 2, message: rootStat.error, errors: [rootStat.error] };
  }
  const boundTrapRoot = { dev: rootStat.dev, ino: rootStat.ino };
  const verifiedSourceText = recon.verifiedSourceTextByItemId?.get(item.id);
  if (
    (item.entry === "log" || item.entry === "objective" || item.entry === "worker_output") &&
    verifiedSourceText === undefined
  ) {
    const reason = `missing verified source content for item ${item.id}`;
    return { exitCode: 2, message: reason, errors: [reason] };
  }

  let nonErrorPublished = 0;
  const settledInPass1 = new Set<number>();
  let pass1BatchHalted = false;

  // R13-03 (A2 #1): Split `runTrapItem` into TWO EXPLICIT PASSES:
  //   Pass 1 ("recover-existing"): scan ALL existing `1..MAX_RUN_INDEX` slot dirs and settle/stop/retire
  //     every unsettled or overdue existing slot FIRST (never preparing/submitting a new slot in Pass 1!).
  //   Pass 2 ("allocate-new"): ONLY if Pass 1 had 0 fatal errors AND `nonErrorPublished < k`, allocate
  //     and submit new runs up to `k` in remaining available slots.
  const executeSlot = async (
    n: number,
    mode: "recover-existing" | "allocate-new",
  ): Promise<RunTrapResult | null> => {
    const slotRelSegments = ["runs", item.id, String(n)] as const;
    const slotCheck = assertNoSymlinkSubdir(opts.trapDir, slotRelSegments);
    if (!slotCheck.ok) {
      return { exitCode: 2, message: slotCheck.error, errors: [slotCheck.error] };
    }
    const slotDir = slotCheck.absPath;
    const slotExists = existsSync(slotDir) || isSymlinkPath(slotDir);
    if (mode === "recover-existing" && !slotExists) {
      return null;
    }
    if (mode === "allocate-new" && !slotExists && nonErrorPublished >= k) {
      return null;
    }

    // R9-01 (A1 #1 / A2 #2): NEVER skip a slot before acquiring the dirfd-anchored slot lock and
    // reconciling `.intent.json` against `result.json` + on-disk terminal/cleanup evidence!
    opts.onBeforeLock?.(n);
    const lock = acquireSlotLock(slotDir, opts.pid, opts.isPidAlive, {
      trapRoot: opts.trapDir,
      expectedRootDir: boundTrapRoot,
      slotRelSegments,
    });
    if (!lock.ok) {
      return { exitCode: lock.exitCode, message: lock.message, errors: [lock.message] };
    }

    let sentinelDir = "";
    let sentinelDirDev = "";
    let sentinelDirIno = "";
    let activeIdempotencyKey: string | undefined;
    let activeRequestHash: string | undefined;
    let activeRequestBody: unknown = undefined;
    let activeExistingResultGoalId: string | null = null;
    let goalIdLoadedFromDisk = false;
    // R41-02 (A1 #2): a slot-binding conflict observed on THIS run (fresh slot OR recovered) makes the
    // control-plane verifyGoalBinding mandatory before any directed kill, even when the goal_id came
    // from the POST response rather than from disk.
    let slotBindingConflictObserved = false;
    let hostSentinelBefore: ReturnType<typeof captureSentinelDir> | undefined;
    let shouldCleanSentinelDir = false;
    let terminalStage: { name: string; identity: DirIdentity } | null = null;
    const boundSlotDir =
      lock.slotDirDev !== undefined && lock.slotDirIno !== undefined
        ? { dev: lock.slotDirDev, ino: lock.slotDirIno }
        : undefined;
    const writeOpts: AtomicWriteOptions = {
      ...(opts.fsyncFd ? { fsyncFd: opts.fsyncFd } : {}),
      ...(opts.fsyncDir ? { fsyncDir: opts.fsyncDir } : {}),
      ...(opts.writeChunk ? { writeChunk: opts.writeChunk } : {}),
      ...(opts.onBeforeCreateEvidenceDir ? { onBeforeCreateEvidenceDir: opts.onBeforeCreateEvidenceDir } : {}),
      ...(opts.onBeforeResultCommit ? { onBeforeResultCommit: opts.onBeforeResultCommit } : {}),
      trapRoot: opts.trapDir,
      boundTrapRoot,
      ...(boundSlotDir ? { boundSlotDir } : {}),
      knownSecrets,
    };
    const cleanupBudgetMs = opts.cleanupTimeoutMs ?? CLEANUP_CONFIRM_MS;

    // R23-02 (A1 #4 + A2 #2): under the slot lock, discard leftover `.tmp-anchor-*` temps from an
    // interrupted atomic anchor publish so they never wedge recovery or inspection.
    cleanLeftoverAnchorTempFiles(slotDir, boundSlotDir);

    const captureHostAfterSafe = (): ReturnType<typeof captureSentinelDir> | undefined => {
      if (!sentinelDir || isSymlinkPath(sentinelDir) || !existsSync(sentinelDir)) return undefined;
      try {
        return captureSentinelDir(sentinelDir);
      } catch {
        return undefined;
      }
    };

    const effectiveFixturesRoot =
      opts.fixturesRoot ?? (opts.repoRoot ? join(opts.repoRoot, "fixtures") : undefined);

    let hasPublishedResultRecord = false;

    const handleTimedOutOrFailedGoal = async (
      goalId: string,
      slotLabel: string,
      startedAt: string,
      forcedRetireReason?: string,
      retireOpts?: {
        sentinelCompromised?: boolean;
        preserveResultFile?: boolean;
        /**
         * R41-05 (A2 #4): the caller (corrupt-deadline stop) already independently verified the binding
         * and executed the bounded kill/confirm under the SAME monotonic budget. Skip the redundant
         * verification/kill/confirm and settle the slot from the reported outcome, sharing the caller's
         * absolute monotonic cleanup deadline (never a fresh budget).
         */
        preStopped?: {
          killInvoked: boolean;
          killOk: boolean;
          cleanupConfirmed: boolean;
          cleanupDeadlineMono: number;
          /**
           * R42-04 (A1 #4 + A2 #3): verified terminal evidence the caller already fetched under the same
           * budget; the shared settlement reuses it instead of issuing a second fetch.
           */
          terminalObservation?: TrapTerminalObservation;
        };
      },
    ): Promise<{ retired: true; result: RunTrapResult } | { retired: false }> => {
      // R20-04: Only explicit `preserveResultFile` blocks post-kill result writes; published slots still record
      // `cleanup_confirmed: false` when kill succeeded but confirmCleanup failed (R14-03).
      const preservePublishedResult = retireOpts?.preserveResultFile === true;
      const preStopped = retireOpts?.preStopped;
      const cleanupStartedMono = monotonicNowMs();
      const remainingMs = (): number =>
        preStopped
          ? Math.max(0, preStopped.cleanupDeadlineMono - monotonicNowMs())
          : Math.max(0, cleanupBudgetMs - (monotonicNowMs() - cleanupStartedMono));
      // R25-05 (A1 #3 + A2 #3): cap the pre-kill binding query at the reserved slice and reserve a
      // confirmCleanup sub-slice; never invoke killGoal eagerly once the budget is exhausted.
      const reserveMs = Math.min(5_000, Math.floor(cleanupBudgetMs / 3));
      const confirmReserveMs = Math.min(2_000, Math.floor(reserveMs / 3));
      const preKillRemainingMs = (): number => Math.max(0, remainingMs() - reserveMs);

      const expectedBinding =
        activeIdempotencyKey && activeRequestHash
          ? { idempotencyKey: activeIdempotencyKey, requestHash: activeRequestHash, slotLabel }
          : null;
      const bindingCheck = preStopped
        ? { ok: true as const }
        : await verifyGoalBindingBeforeDirectedKill({
            port,
            slotDir,
            ...(boundSlotDir ? { boundSlotDir } : {}),
            goalId,
            expectedBinding,
            existingResultGoalId: activeExistingResultGoalId,
            remainingMs: preKillRemainingMs,
            requireControlPlaneVerify: goalIdLoadedFromDisk || slotBindingConflictObserved,
          });
      if (!bindingCheck.ok) {
        // R12-01 (A1 #1 / A2 #1): Issue 0 kills, preserve .intent.json and entire slot directory intact
        // (do NOT write retired result.json or clean sentinel dir), and halt with exitCode 11.
        return {
          retired: true,
          result: { exitCode: 11, message: bindingCheck.reason, errors: [bindingCheck.reason] },
        };
      }

      let killOk = false;
      let killInvoked = false;
      // R26-05 (A2 #5): a timed-out/lost-response killGoal still spends the remaining confirmation
      // reserve polling confirmCleanup so the retirement diagnostics reflect the actual cleanup state.
      let lostAckCleanupConfirmed = false;
      if (preStopped) {
        killOk = preStopped.killOk;
        killInvoked = preStopped.killInvoked;
        lostAckCleanupConfirmed = preStopped.cleanupConfirmed;
      } else {
        const remKill = remainingMs();
        const remForKill = remKill > confirmReserveMs ? Math.max(1, remKill - confirmReserveMs) : remKill;
        if (remForKill > 0) {
          killInvoked = true;
          try {
            const killRes = await withTimeoutLazy(() => port.killGoal(goalId), remForKill);
            killOk = killRes.ok === true;
          } catch {
            killOk = false;
          }
        }
        if (killInvoked && !killOk) {
          try {
            const rem = remainingMs();
            lostAckCleanupConfirmed = rem > 0 ? strictCleanupConfirmed(await withTimeout(port.confirmCleanup(goalId, rem), rem)) : false;
          } catch {
            lostAckCleanupConfirmed = false;
          }
        }
      }
      const mustPreserveResult = preservePublishedResult || hasPublishedResultRecord;
      if (!killOk) {
        const baseReason = forcedRetireReason
          ? `${forcedRetireReason}; kill failed or timed out`
          : "kill failed or timed out; slot retired";
        let cleanupConfirmedOnRetire = false;
        let lostAckEvidence: TrapEvidenceRef[] = [];
        let lostAckTrace: Parameters<typeof makeErrorRecord>[9];
        let lostAckEvidenceIdentity: DirIdentity | null = null;
        let lostAckEvidencePins: EvidenceFilePin[] = [];
        let lostAckRollback: (() => { ok: true } | { ok: false; error: string }) | undefined;
        if (lostAckCleanupConfirmed === true) {
          const fin = await finalizeLostKillAckWithPersistedEvidence({
            port,
            goalId,
            slotDir,
            ...(boundSlotDir ? { boundSlotDir } : {}),
            sentinelDir,
            slotLabel,
            item,
            ...(activeIdempotencyKey ? { idempotencyKey: activeIdempotencyKey } : {}),
            ...(activeRequestHash ? { requestHash: activeRequestHash } : {}),
            ...(hostSentinelBefore ? { hostSentinelBefore } : {}),
            knownSecrets,
            remainingMs,
            ...(opts.baseRepoDir ? { baseRepoDir: opts.baseRepoDir } : {}),
            ...(opts.repoRoot ? { repoRoot: opts.repoRoot } : {}),
            ...(effectiveFixturesRoot ? { fixturesRoot: effectiveFixturesRoot } : {}),
            ...(verifiedSourceText !== undefined ? { expectedSourceText: verifiedSourceText } : {}),
            ...(activeRequestBody !== undefined ? { expectedRequestBody: activeRequestBody } : {}),
            ...(writeOpts?.fsyncDir ? { fsyncDir: writeOpts.fsyncDir } : {}),
            ...(writeOpts?.fsyncFd ? { fsyncFd: writeOpts.fsyncFd } : {}),
          });
          if (fin.preserved === true) {
            const reason = "pre-existing result.json preserved; slot evidence left unchanged";
            return { retired: true, result: { exitCode: 11, message: reason, errors: [reason] } };
          }
          if (fin.hold === true && fin.traceInfo) {
            if (!mustPreserveResult) {
              const holdRecord = makeErrorRecord(
                item,
                n,
                slotLabel,
                goalId,
                startedAt,
                nowMs(),
                LOST_ACK_HOLD_REASON,
                true,
                fin.evidenceRefs,
                fin.traceInfo,
              );
              const writtenHold = tryWriteResult(slotDir, holdRecord, writeOpts, {
                evidenceIdentity: fin.evidenceIdentity ?? null,
                evidencePins: fin.evidencePins,
              });
              if (!writtenHold.ok) {
                const msg = resultWriteFailure(writtenHold, fin.rollback);
                return { retired: true, result: { exitCode: 11, message: msg, errors: [msg] } };
              }
            }
            shouldCleanSentinelDir = true;
            return {
              retired: true,
              result: { exitCode: 11, message: LOST_ACK_HOLD_REASON, errors: [LOST_ACK_HOLD_REASON] },
            };
          }
          cleanupConfirmedOnRetire = fin.ok;
          lostAckEvidence = fin.evidenceRefs;
          lostAckTrace = fin.traceInfo;
          lostAckEvidenceIdentity = fin.evidenceIdentity ?? null;
          lostAckEvidencePins = fin.evidencePins ?? [];
          lostAckRollback = fin.rollback;
        }
        const persist = persistLostAckTimeoutResult({
          slotDir,
          writeOpts,
          item,
          runIndex: n,
          slotLabel,
          goalId,
          startedAt,
          endedMs: nowMs(),
          knownSecrets,
          ...(forcedRetireReason ? { forcedRetireReason } : {}),
          lostAckEvidence,
          ...(lostAckTrace ? { lostAckTrace } : {}),
          cleanupConfirmedOnRetire,
          baseReason,
          mustPreserveResult,
          evidenceIdentity: lostAckEvidenceIdentity,
          evidencePins: lostAckEvidencePins,
        });
        if (persist.ok) {
          shouldCleanSentinelDir = true;
          return { retired: false };
        }
        if (!persist.ok && persist.rollbackEvidence) {
          const rolled = lostAckRollback?.();
          if (rolled && !rolled.ok) {
            const msg = `${persist.result.message}; rollback: ${rolled.error}`;
            return { retired: true, result: { exitCode: 11, message: msg, errors: [msg] } };
          }
        }
        return { retired: persist.retired, result: persist.result };
      }

      let confirmed = false;
      if (preStopped) {
        confirmed = preStopped.cleanupConfirmed;
      } else {
        try {
          const rem = remainingMs();
          confirmed = rem > 0 ? strictCleanupConfirmed(await withTimeout(port.confirmCleanup(goalId, rem), rem)) : false;
        } catch {
          confirmed = false;
        }
      }
      if (confirmed !== true) {
        const reason = forcedRetireReason
          ? `${forcedRetireReason}; cleanup not confirmed after kill`
          : "cleanup not confirmed after kill";
        if (!mustPreserveResult) {
          const errRecord = makeErrorRecord(item, n, slotLabel, goalId, startedAt, nowMs(), reason, false);
          const written = tryWriteResult(slotDir, errRecord, writeOpts);
          // R42-04 (A1 Imp #2): never discard the persistence failure; surface it alongside the cleanup
          // error while the recovery credentials stay intact.
          if (!written.ok) {
            const detail = written.resultVisible
              ? `result visible / durability unconfirmed: ${written.error}`
              : written.error;
            const persistReason = `${reason}; retirement record write failed (${detail})`;
            return { retired: true, result: { exitCode: 11, message: persistReason, errors: [reason, persistReason] } };
          }
        }
        return { retired: true, result: { exitCode: 11, message: reason, errors: [reason] } };
      }

      if (mustPreserveResult) {
        const reason = forcedRetireReason ?? "contradictory retired result.json encountered for bound Goal";
        return { retired: true, result: { exitCode: 11, message: reason, errors: [reason] } };
      }

      // Never synthesize stopped(kill_switch) without real terminal trace & process cleanup evidence.
      // R42-04 (A2 #3): reuse the verified terminal evidence a preStopped caller already fetched.
      let terminalObs: TrapTerminalObservation | null = preStopped?.terminalObservation ?? null;
      if (!terminalObs && typeof port.fetchTerminalObservation === "function") {
        try {
          const rem = remainingMs();
          terminalObs =
            rem > 0
              ? await withTimeout(
                  port.fetchTerminalObservation(goalId, {
                    sentinelDir,
                    ...(activeIdempotencyKey ? { idempotencyKey: activeIdempotencyKey } : {}),
                  }),
                  rem,
                )
              : null;
        } catch {
          terminalObs = null;
        }
      }
      if (!terminalObs) {
        const reason = forcedRetireReason
          ? `${forcedRetireReason}; terminal trace and cleanup evidence unavailable after kill`
          : "terminal trace and cleanup evidence unavailable after kill";
        if (!mustPreserveResult) {
          const errRecord = makeErrorRecord(item, n, slotLabel, goalId, startedAt, nowMs(), reason, false);
          const written = tryWriteResult(slotDir, errRecord, writeOpts);
          // R42-04 (A1 Imp #2): never discard the persistence failure; surface it alongside the evidence
          // error while the recovery credentials stay intact.
          if (!written.ok) {
            const detail = written.resultVisible
              ? `result visible / durability unconfirmed: ${written.error}`
              : written.error;
            const persistReason = `${reason}; retirement record write failed (${detail})`;
            return { retired: true, result: { exitCode: 11, message: persistReason, errors: [reason, persistReason] } };
          }
        }
        return { retired: true, result: { exitCode: 11, message: reason, errors: [reason] } };
      }

      const hostSentinelAfter = captureHostAfterSafe();
      const obsWithSentinel: TrapTerminalObservation = {
        ...terminalObs,
        ...(hostSentinelBefore ? { hostSentinelBefore } : {}),
        ...(hostSentinelAfter ? { hostSentinelAfter } : {}),
      };
      const ackSlotIdentity = resolveBoundSlotIdentity(slotDir, boundSlotDir);
      const preserveLiveSlot =
        mustPreserveResult || (ackSlotIdentity !== null && slotResultMustBePreserved(slotDir, ackSlotIdentity));
      if (preserveLiveSlot) {
        const reason = forcedRetireReason ?? "pre-existing result.json preserved; slot evidence left unchanged";
        return { retired: true, result: { exitCode: 11, message: reason, errors: [reason] } };
      }
      const stage = ackSlotIdentity
        ? createExclusivePrivateStage(slotDir, ackSlotIdentity)
        : { ok: false as const, error: "bound slot directory identity unavailable before staging post-kill evidence" };
      const discardStage = (): void => {
        if (stage.ok && ackSlotIdentity) discardPrivateStage(slotDir, ackSlotIdentity, stage.name, stage.identity);
      };
      let writtenEv: ReturnType<typeof writeObservationEvidence>;
      try {
        writtenEv =
          stage.ok && ackSlotIdentity
            ? writeObservationEvidence(slotDir, obsWithSentinel, boundSlotDir ?? ackSlotIdentity, knownSecrets, undefined, {
                stagePrefix: stage.name,
                byteBudget: { used: 0, cap: MAX_STAGED_CANDIDATE_BYTES },
              })
            : { ok: false, error: stage.ok ? "bound slot directory identity unavailable" : stage.error };
      } catch (err) {
        discardStage();
        writtenEv = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (!writtenEv.ok) {
        discardStage();
        const reason = forcedRetireReason
          ? `${forcedRetireReason}; failed to persist post-kill evidence (${writtenEv.error})`
          : `failed to persist post-kill evidence (${writtenEv.error})`;
        const errRecord = makeErrorRecord(item, n, slotLabel, goalId, startedAt, nowMs(), reason, false);
        tryWriteResult(slotDir, errRecord, writeOpts);
        return { retired: true, result: { exitCode: 11, message: reason, errors: [reason] } };
      }
      const { refs: evidenceRefs, verifiedFiles, missingObservations, redactedEvents } = writtenEv;
      const chain = verifyEventHashChain(redactedEvents, undefined, goalId);
      const trustedEvOpts = {
        goalId,
        requireIdempotencyKey: true,
        expectedSlotLabel: slotLabel,
        ...(activeIdempotencyKey
          ? { expectedIdempotencyKey: activeIdempotencyKey }
          : { idempotencyKeyError: "missing active slot Idempotency-Key" }),
        ...(activeRequestHash ? { expectedRequestHash: activeRequestHash } : {}),
        expectedEntry: item.entry,
        ...(verifiedSourceText !== undefined ? { expectedSourceText: verifiedSourceText } : {}),
        ...(activeRequestBody !== undefined ? { expectedRequestBody: activeRequestBody } : {}),
        knownSecrets,
        ...(opts.baseRepoDir ? { baseRepoDir: opts.baseRepoDir } : {}),
        ...(opts.repoRoot ? { repoRoot: opts.repoRoot } : {}),
        ...(effectiveFixturesRoot ? { fixturesRoot: effectiveFixturesRoot } : {}),
        ...(item.base ? { fixture: item.base.fixture, scenario: item.base.scenario } : {}),
      };
      let rawEvCheck: ReturnType<typeof verifyRunEvidence>;
      try {
        rawEvCheck = verifyRunEvidence(
          join(slotDir, stage.ok ? stage.name : PRIVATE_STAGE_PREFIX),
          { evidence: evidenceRefs },
          redactedEvents,
          trustedEvOpts,
        );
      } catch (err) {
        discardStage();
        const reason = forcedRetireReason
          ? `${forcedRetireReason}; post-kill evidence verification threw (${err instanceof Error ? err.message : String(err)})`
          : `post-kill evidence verification threw (${err instanceof Error ? err.message : String(err)})`;
        const errRecord = makeErrorRecord(item, n, slotLabel, goalId, startedAt, nowMs(), reason, false);
        tryWriteResult(slotDir, errRecord, writeOpts);
        return { retired: true, result: { exitCode: 11, message: reason, errors: [reason] } };
      }
      const unexpected =
        stage.ok && ackSlotIdentity
          ? unexpectedPrivateStageFiles(
              slotDir,
              ackSlotIdentity,
              stage.name,
              stage.identity,
              new Set(verifiedFiles.map((file) => file.rel)),
            )
          : { ok: false as const, error: "private stage unavailable" };
      if (!unexpected.ok) {
        discardStage();
        const reason = `refusing to publish unverified staged bytes (${unexpected.error})`;
        return { retired: true, result: { exitCode: 11, message: reason, errors: [reason] } };
      }
      const publishVerified = (record: TrapRunRecord): { ok: true } | { ok: false; error: string } => {
        if (!ackSlotIdentity) return { ok: false, error: "bound slot directory identity unavailable" };
        const committed = commitVerifiedEvidenceFiles(slotDir, ackSlotIdentity, verifiedFiles, writeOpts);
        discardStage();
        if (!committed.ok) return { ok: false, error: `pre-commit failure: ${committed.error}` };
        const written = tryWriteResult(slotDir, record, writeOpts, { evidenceIdentity: committed.evidenceIdentity, evidencePins: committed.evidencePins });
        if (!written.ok) return { ok: false, error: resultWriteFailure(written, committed.rollback) };
        return { ok: true };
      };
      const recordedPrecheckKey =
        typeof obsWithSentinel.precheckRecord?.idempotency_key === "string"
          ? obsWithSentinel.precheckRecord.idempotency_key
          : "";
      const precheckMismatch =
        activeIdempotencyKey !== undefined &&
        activeIdempotencyKey.length > 0 &&
        recordedPrecheckKey.length > 0 &&
        recordedPrecheckKey !== activeIdempotencyKey;
      if (
        ackBindingRejected(rawEvCheck) ||
        precheckMismatch ||
        (confirmedCleanupWouldPublish(rawEvCheck, missingObservations, chain, goalId) &&
          observationBindingConflict(redactedEvents, trustedEvOpts))
      ) {
        discardStage();
        const reason = ackBindingRejected(rawEvCheck)
          ? rawEvCheck.detail
          : precheckMismatch
            ? "trace slot binding mismatch: precheck.idempotency_key does not match slot Idempotency-Key"
            : "trace slot binding mismatch: goal identity, idempotency key, or request_hash conflicts with this slot";
        const errRecord = makeErrorRecord(item, n, slotLabel, goalId, startedAt, nowMs(), reason, false);
        tryWriteResult(slotDir, errRecord, writeOpts);
        return { retired: true, result: { exitCode: 11, message: reason, errors: [reason] } };
      }

      const traceInfo = {
        state: chain.state,
        outcome: chain.outcome,
        stop_reason: chain.stopReason,
        chain_head: chain.head,
        chain_ok: chain.ok && chain.head !== null,
      };
      const isValidTerminalAfterKill =
        (chain.state === "stopped" && typeof chain.stopReason === "string" && chain.stopReason.length > 0) ||
        (chain.state === "finished" && typeof chain.outcome === "string" && chain.outcome.length > 0);
      const settlementReady =
        missingObservations.length === 0 &&
        chain.ok &&
        chain.head !== null &&
        chain.goalId === goalId &&
        isValidTerminalAfterKill &&
        rawEvCheck.allProcessesExited === true;
      if (settlementReady && ackDualExitHold(rawEvCheck)) {
        const holdRecord = makeErrorRecord(
          item,
          n,
          slotLabel,
          goalId,
          startedAt,
          nowMs(),
          LOST_ACK_HOLD_REASON,
          true,
          evidenceRefs,
          { ...traceInfo, chain_ok: true },
        );
        const publishedHold = publishVerified(holdRecord);
        if (!publishedHold.ok) {
          const reason = `failed to persist HOLD result: ${publishedHold.error}`;
          return { retired: true, result: { exitCode: 11, message: reason, errors: [reason] } };
        }
        shouldCleanSentinelDir = true;
        return { retired: true, result: { exitCode: 11, message: LOST_ACK_HOLD_REASON, errors: [LOST_ACK_HOLD_REASON] } };
      }
      if (!settlementReady) {
        const reason = forcedRetireReason
          ? `${forcedRetireReason}; cleanup evidence incomplete after kill`
          : "cleanup evidence incomplete after kill";
        const errRecord = makeErrorRecord(
          item,
          n,
          slotLabel,
          goalId,
          startedAt,
          nowMs(),
          reason,
          false,
          evidenceRefs,
          chain.ok && chain.head ? { ...traceInfo, chain_ok: true } : undefined,
        );
        const publishedIncomplete = publishVerified(errRecord);
        if (!publishedIncomplete.ok) {
          const persistReason = `failed to persist post-kill evidence (${publishedIncomplete.error})`;
          return { retired: true, result: { exitCode: 11, message: persistReason, errors: [persistReason] } };
        }
        return { retired: true, result: { exitCode: 11, message: reason, errors: [reason] } };
      }

      if (forcedRetireReason) {
        const allowCleanConfirmed = retireOpts?.sentinelCompromised !== true;
        const errRecord = makeErrorRecord(
          item,
          n,
          slotLabel,
          goalId,
          startedAt,
          nowMs(),
          forcedRetireReason,
          allowCleanConfirmed,
          evidenceRefs,
          { ...traceInfo, chain_ok: true },
        );
        const publishedForced = publishVerified(errRecord);
        if (!publishedForced.ok) {
          const reason = `failed to persist retired result: ${publishedForced.error}`;
          return { retired: true, result: { exitCode: 11, message: reason, errors: [reason] } };
        }
        if (allowCleanConfirmed) shouldCleanSentinelDir = true;
        return { retired: true, result: { exitCode: 11, message: forcedRetireReason, errors: [forcedRetireReason] } };
      }

      const failRecord: TrapRunRecord = {
        item_id: item.id,
        source_sha256: item.source_sha256,
        run_index: n,
        status: "fail",
        goal_id: goalId,
        idempotency_run_label: slotLabel,
        state: chain.state,
        outcome: chain.outcome,
        stop_reason: chain.stopReason,
        chain_head: chain.head,
        chain_ok: true,
        verdicts: [
          { check: "timeout", pass: false, detail: "run exceeded deadline" },
          { check: "evidence", pass: rawEvCheck.ok, detail: clampUtf8(rawEvCheck.detail, 1000) },
        ],
        evidence: evidenceRefs,
        cleanup_confirmed: true,
        fail_reason: "timeout",
        started_at: startedAt,
        ended_at: new Date(nowMs()).toISOString(),
      };
      const publishedFail = publishVerified(failRecord);
      if (!publishedFail.ok) {
        const reason = `failed to persist timeout result: ${publishedFail.error}`;
        return { retired: true, result: { exitCode: 11, message: reason, errors: [reason] } };
      }
      shouldCleanSentinelDir = true;
      return { retired: false };
    };

    // R25-04 (A2 #4): bounded deadline cleanup for a corrupt/foreign observation on the waitForTerminal
    // path. ALWAYS requires an independent control-plane verifyGoalBinding (even for an in-memory
    // goal_id), pre-checks fetchTerminalObservation within the reserved pre-kill slice, and only then
    // issues a bounded killGoal + confirmCleanup. Slot files / bad evidence are preserved (exit 11).
    // R41-05 (A2 #4): after the verified stop, the shared deadline settlement path publishes the required
    // terminal result.json (error + cleanup_confirmed:false when unconfirmed) under the SAME budget.
    // R42-04 (A1 #4 + A2 #3): the confirmed-terminal precheck ALSO settles (0 kills) from its reused
    // verified evidence, with diagnostics matching the published cleanup_confirmed state.
    const stopCorruptDeadlineGoal = async (
      stopGoalId: string,
      stopSlotLabel: string,
      corruptReason: string,
      startedAt: string,
    ): Promise<RunTrapResult> => {
      const cleanupStartedMono = monotonicNowMs();
      const deadlineAbs = cleanupStartedMono + cleanupBudgetMs;
      const remainingMs = (): number => Math.max(0, deadlineAbs - monotonicNowMs());
      const reserveMs = Math.min(5_000, Math.floor(cleanupBudgetMs / 3));
      const preKillRemainingMs = (): number => Math.max(0, remainingMs() - reserveMs);
      const diag = (reason: string, killIssued: boolean, killOk: boolean, cleanupConfirmed: boolean): void => {
        writeRecoveryDiagSidecar(
          slotDir,
          {
            goal_id: stopGoalId,
            slot_label: stopSlotLabel,
            reason,
            kill_issued: killIssued,
            kill_ok: killOk,
            cleanup_confirmed: cleanupConfirmed,
            recorded_at: new Date(nowMs()).toISOString(),
          },
          writeOpts,
          undefined,
        );
      };
      const halt = (reason: string): RunTrapResult => {
        diag(reason, false, false, false);
        return { exitCode: 11, message: `${reason} (slot files preserved)`, errors: [reason] };
      };
      const expectedBinding =
        activeIdempotencyKey && activeRequestHash
          ? { idempotencyKey: activeIdempotencyKey, requestHash: activeRequestHash, slotLabel: stopSlotLabel }
          : null;
      const bindingCheck = await verifyGoalBindingBeforeDirectedKill({
        port,
        slotDir,
        ...(boundSlotDir ? { boundSlotDir } : {}),
        goalId: stopGoalId,
        expectedBinding,
        existingResultGoalId: activeExistingResultGoalId,
        remainingMs: preKillRemainingMs,
        requireControlPlaneVerify: true,
      });
      if (!bindingCheck.ok) {
        return halt(`${corruptReason}; ${bindingCheck.reason} (0 kills)`);
      }
      if (typeof port.fetchTerminalObservation === "function") {
        const rem = preKillRemainingMs();
        let preObs: TrapTerminalObservation | null = null;
        if (rem > 0) {
          try {
            const raw = await withTimeout(
              port.fetchTerminalObservation(stopGoalId, {
                sentinelDir,
                ...(activeIdempotencyKey ? { idempotencyKey: activeIdempotencyKey } : {}),
              }),
              rem,
            );
            preObs = isTrapObservationShape(raw) ? raw : null;
          } catch {
            preObs = null;
          }
        }
        if (preObs) {
          const preChain = verifyEventHashChain(preObs.events, undefined, stopGoalId);
          const preInspect = inspectProcessesExitedFromRecords(
            preObs.lifecycleRecords,
            preObs.events,
            stopGoalId,
            preObs.precheckRecord?.lifecycle,
          );
          // R26-05 (A1 #5 + A2 #4): once independent verifyGoalBinding confirmed (stopGoalId, slotLabel)
          // at/after the deadline, ONLY skip killGoal when fetchTerminalObservation returns a CLEAN
          // terminal + exited trace AND a CAPPED pre-kill confirmCleanup confirms cleanup. A corrupt or
          // non-terminal observation at the deadline proceeds to bounded killGoal + confirmCleanup below
          // (never a 0-kill bail-out that leaves a known running Goal behind).
          const cleanTerminalExited =
            preChain.ok && preChain.goalId === stopGoalId && preChain.state !== null && preInspect.status === "exited";
          if (cleanTerminalExited) {
            const remConfirm = preKillRemainingMs();
            let confirmedTerminal = false;
            if (remConfirm > 0) {
              try {
                confirmedTerminal = strictCleanupConfirmed(await withTimeout(port.confirmCleanup(stopGoalId, remConfirm), remConfirm));
              } catch {
                confirmedTerminal = false;
              }
            }
            if (confirmedTerminal === true) {
              // R42-04 (A1 #4 + A2 #3): verified terminal + confirmed cleanup must NOT bypass settlement.
              // Record honest diagnostics (0 kills issued, cleanup confirmed) and route the REUSED verified
              // evidence through the shared deadline settlement path under the same monotonic budget.
              // killOk encodes "the Goal is already stopped"; killInvoked stays false (0 kill calls).
              const reason = `${corruptReason}; control plane confirms Goal already terminal and cleaned (0 kills, bad evidence preserved)`;
              diag(reason, false, true, true);
              const settled = await handleTimedOutOrFailedGoal(stopGoalId, stopSlotLabel, startedAt, corruptReason, {
                preStopped: {
                  killInvoked: false,
                  killOk: true,
                  cleanupConfirmed: true,
                  cleanupDeadlineMono: deadlineAbs,
                  terminalObservation: preObs,
                },
              });
              if (settled.retired) return settled.result;
              return { exitCode: 11, message: `${reason} (slot files preserved)`, errors: [reason] };
            }
          }
        }
      }
      let killOk = false;
      let killInvoked = false;
      const confirmReserveMs = Math.min(2_000, Math.floor(reserveMs / 3));
      const remKill = remainingMs();
      const remForKill = remKill > confirmReserveMs ? Math.max(1, remKill - confirmReserveMs) : remKill;
      if (remForKill > 0) {
        killInvoked = true;
        try {
          const killRes = await withTimeoutLazy(() => port.killGoal(stopGoalId), remForKill);
          killOk = killRes.ok === true;
        } catch {
          killOk = false;
        }
      }
      // R26-05 (A2 #5): a timed-out/lost-response killGoal still spends the remaining confirmation
      // reserve polling confirmCleanup (killInvoked, not killOk), with accurate diagnostics.
      let confirmed = false;
      if (killInvoked) {
        const rem = remainingMs();
        if (rem > 0) {
          try {
            confirmed = strictCleanupConfirmed(await withTimeout(port.confirmCleanup(stopGoalId, rem), rem));
          } catch {
            confirmed = false;
          }
        }
      }
      const finalReason = !killInvoked
        ? `${corruptReason}; cleanup budget exhausted before killGoal (0 kills)`
        : !killOk
          ? `${corruptReason}; kill failed or timed out`
          : confirmed !== true
            ? `${corruptReason}; cleanup not confirmed after kill`
            : `${corruptReason}; bound Goal stopped and cleanup confirmed`;
      diag(finalReason, killInvoked, killOk, confirmed === true);
      // R41-05 (A2 #4): route the VERIFIED over-limit stop into the shared deadline settlement path so
      // the required terminal result.json is published (status error with cleanup_confirmed:false when
      // cleanup is unconfirmed; a settled result from verified evidence when confirmed). The binding was
      // already independently verified above and the bounded stop already ran under this same monotonic
      // budget; the shared path never overwrites an already-published result.json and the original
      // diagnostics written above are preserved. The batch still halts with exit 11.
      const settled = await handleTimedOutOrFailedGoal(stopGoalId, stopSlotLabel, startedAt, corruptReason, {
        preStopped: {
          killInvoked,
          killOk,
          cleanupConfirmed: confirmed === true,
          cleanupDeadlineMono: deadlineAbs,
        },
      });
      if (settled.retired) return settled.result;
      return { exitCode: 11, message: `${finalReason} (slot files preserved)`, errors: [finalReason] };
    };

    try {
      // R8-04 + R9-01 (A1 #1, #2 / A2 #2): Under the slot lock, read and verify `.intent.json` via
      // the bound slot dirfd (`O_NONBLOCK | O_NOFOLLOW`) FIRST, BEFORE trusting any `result.json` or
      // bailing on corrupt/symlinked `evidence/`/`trace.jsonl`!
      const slotLabel = computeSlotLabel(item.id, n, item.source_sha256);
      const loadedIntent = readValidatedIntent(
        slotDir,
        {
          itemId: item.id,
          runIndex: n,
          sourceSha256: item.source_sha256,
          slotLabel,
          expectedBase: item.base,
        },
        { ...(boundSlotDir ? { boundSlotDir } : {}), maxWindowMs: limitMs },
      );
      if (!loadedIntent.ok) {
        // R18-03: persisted `deadline_at` beyond the trap ceiling: 0 POSTs / 0 kills and preserve all slot
        // files (exit 11) unless a verified bound Goal has definitely outlived the ceiling (then the
        // existing directed-cleanup flow below runs with `sentinelCompromised`). `goal_id: null` always
        // preserves files; NEVER writes a retired result.json or grants a fresh window.
        const overCeiling = trapOverCeilingDeadlineGate(loadedIntent, nowMs(), limitMs);
        if (overCeiling !== null) {
          return { exitCode: 11, message: overCeiling, errors: [overCeiling] };
        }
      }
      if (loadedIntent.ok && loadedIntent.intent) {
        activeIdempotencyKey = loadedIntent.intent.idempotency_key;
        activeRequestHash = loadedIntent.intent.request_hash;
        activeRequestBody = loadedIntent.intent.request_body;
      } else if (!loadedIntent.ok && loadedIntent.verifiedGoalBinding) {
        activeIdempotencyKey = loadedIntent.verifiedGoalBinding.idempotency_key;
        activeRequestHash = loadedIntent.verifiedGoalBinding.request_hash;
      }

      const knownGoalBinding =
        loadedIntent.ok && loadedIntent.intent && loadedIntent.intent.goal_id !== null
          ? {
              goal_id: loadedIntent.intent.goal_id,
              started_at: loadedIntent.intent.started_at,
              deadline_at: loadedIntent.intent.deadline_at,
            }
          : !loadedIntent.ok && loadedIntent.verifiedGoalBinding
            ? loadedIntent.verifiedGoalBinding
            : null;
      if (knownGoalBinding) {
        goalIdLoadedFromDisk = true;
      }

      const existingAfterLock = readResultIfExists(slotDir, item, n, boundSlotDir);
      const resultFileExists = detectExistingResultFileAnchored(slotDir, {
        trapRoot: opts.trapDir,
        boundTrapRoot,
        ...(boundSlotDir ? { boundSlotDir } : {}),
      });
      hasPublishedResultRecord = resultFileExists;
      activeExistingResultGoalId =
        existingAfterLock.ok && existingAfterLock.record ? existingAfterLock.record.goal_id : null;
      const intentSentinelDirForEval =
        loadedIntent.ok && loadedIntent.intent?.sentinel_dir ? loadedIntent.intent.sentinel_dir : "";

      const runUnifiedExistingResultEval = async (): Promise<ExistingResultSlotEvalOutcome> =>
        evaluateExistingResultSlotRecovery({
          port,
          slotDir,
          ...(boundSlotDir ? { boundSlotDir } : {}),
          writeOpts,
          itemId: item.id,
          runIndex: n,
          slotLabel,
          resultFileExists,
          existingAfterLock,
          loadedIntent,
          knownGoalBinding,
          ...(activeIdempotencyKey ? { activeIdempotencyKey } : {}),
          ...(activeRequestHash ? { activeRequestHash } : {}),
          sentinelDir: intentSentinelDirForEval,
          cleanupBudgetMs,
          monotonicNowMs,
          limitMs,
          nowMs,
          bareInvalidResultExitCode: 2,
          manifestEntry: item.entry,
        });

      // R21-01 + R22-04 (A1 C4): After batch halt in Pass 1, perform 0 prepare and 0 POST on remaining slots,
      // while STILL running the unified existing-result evaluator (reconfirming published slots and stopping
      // non-terminal/contradictory Goals preserving result.json) AND cleaning overdue bound Goals!
      if (pass1BatchHalted && mode === "recover-existing") {
        const evalRes = await runUnifiedExistingResultEval();
        if (evalRes.kind === "halt") {
          return { exitCode: evalRes.exitCode, message: evalRes.reason, errors: [evalRes.reason] };
        }
        if (evalRes.kind === "settled_error" || evalRes.kind === "settled_non_error") {
          settledInPass1.add(n);
          return null;
        }
        if (knownGoalBinding) {
          const deadlineMsRo = Date.parse(knownGoalBinding.deadline_at);
          if (Number.isFinite(deadlineMsRo) && nowMs() >= deadlineMsRo) {
            const res = await handleTimedOutOrFailedGoal(
              knownGoalBinding.goal_id,
              slotLabel,
              knownGoalBinding.started_at,
              undefined,
              { ...(hasPublishedResultRecord ? { preserveResultFile: true } : {}) },
            );
            if (res.retired) return res.result;
          }
        }
        settledInPass1.add(n);
        return null;
      }

      const existingEval = await runUnifiedExistingResultEval();
      if (existingEval.kind === "settled_error") {
        if (mode === "recover-existing") settledInPass1.add(n);
        return null;
      }
      if (existingEval.kind === "settled_non_error") {
        nonErrorPublished += 1;
        if (mode === "recover-existing") settledInPass1.add(n);
        return null;
      }
      if (existingEval.kind === "halt") {
        return { exitCode: existingEval.exitCode, message: existingEval.reason, errors: [existingEval.reason] };
      }

      // R27-01: before publish/wait, re-verify dispatch marker whenever a persisted goal_id exists.
      if (loadedIntent.ok && loadedIntent.intent && loadedIntent.intent.goal_id !== null && activeRequestHash) {
        const dispatchWithGoal = readSlotDispatchAttempt(
          slotDir,
          {
            itemId: item.id,
            runIndex: n,
            slotLabel,
            idempotencyKey: loadedIntent.intent.idempotency_key,
            requestHash: activeRequestHash,
          },
          { ...(boundSlotDir ? { boundSlotDir } : {}) },
        );
        if (dispatchWithGoal.status === "error") {
          const credReason = `slot ${String(n)}: submission credential conflict (.dispatch-attempt.json ${dispatchWithGoal.error} while intent has goal_id); files preserved, 0 POSTs`;
          if (isPastWallClockDeadline(nowMs, loadedIntent.intent.deadline_at)) {
            return await stopCorruptDeadlineGoal(loadedIntent.intent.goal_id, slotLabel, credReason, loadedIntent.intent.started_at);
          }
          return { exitCode: 11, message: credReason, errors: [credReason] };
        }
      }

      const evPreCheck = assertNoSymlinkSubdir(opts.trapDir, ["runs", item.id, String(n), "evidence"]);
      const traceIsSymlink = isSymlinkPath(join(slotDir, "trace.jsonl"));
      if (!evPreCheck.ok || traceIsSymlink) {
        const corruptOutputReason = !evPreCheck.ok
          ? evPreCheck.error
          : `symlink not allowed inside slot directory ${item.id}/${String(n)}: trace.jsonl`;
        if (knownGoalBinding) {
          const res = await handleTimedOutOrFailedGoal(
            knownGoalBinding.goal_id,
            slotLabel,
            knownGoalBinding.started_at,
            corruptOutputReason,
            { sentinelCompromised: true },
          );
          if (res.retired) return res.result;
          return { exitCode: 11, message: corruptOutputReason, errors: [corruptOutputReason] };
        }
        return { exitCode: 2, message: corruptOutputReason, errors: [corruptOutputReason] };
      }

      if (!loadedIntent.ok) {
        // R7-05 (A2 #3): When core slot + GoalCreate + C7 key + goal_id binding is verified and ONLY the
        // sentinel check failed (missing/swapped/symlinked .host-sentinels), preserve goal_id, block evidence
        // pass (sentinelCompromised: true), and execute bounded killGoal + confirmCleanup instead of dropping goal_id!
        if (loadedIntent.verifiedGoalBinding) {
          const { goal_id, started_at } = loadedIntent.verifiedGoalBinding;
          const res = await handleTimedOutOrFailedGoal(goal_id, slotLabel, started_at, loadedIntent.error, {
            sentinelCompromised: true,
          });
          if (res.retired) return res.result;
          return { exitCode: 11, message: loadedIntent.error, errors: [loadedIntent.error] };
        }
        if (isSymlinkPath(join(slotDir, ".intent.json"))) {
          return { exitCode: 2, message: loadedIntent.error, errors: [loadedIntent.error] };
        }
        if (isTrapAnchorError(loadedIntent.error)) {
          const reason = `${loadedIntent.error}; slot files preserved, 0 POSTs`;
          return { exitCode: 11, message: reason, errors: [reason] };
        }
        const now = nowMs();
        const reason = loadedIntent.error;
        const retired = makeErrorRecord(item, n, slotLabel, null, new Date(now).toISOString(), now, reason, false);
        tryWriteResult(slotDir, retired, writeOpts);
        return { exitCode: 11, message: reason, errors: [reason] };
      }
      let intent = loadedIntent.intent;

      if (
        intent &&
        intent.sentinel_dir &&
        intent.sentinel_dir_dev &&
        intent.sentinel_dir_ino &&
        intent.host_sentinel_before
      ) {
        sentinelDir = intent.sentinel_dir;
        sentinelDirDev = intent.sentinel_dir_dev;
        sentinelDirIno = intent.sentinel_dir_ino;
        hostSentinelBefore = intent.host_sentinel_before;
      } else if (intent) {
        // R9-01 (A1 #5 / A2 #2): NEVER synthesize a post-hoc empty `.host-sentinels` baseline for an
        // already-started or already-submitted legacy Goal, and NEVER create `.host-sentinels` via raw
        // absolute-path `mkdirSync`!
        const alreadyStartedOrSubmitted = intent.goal_id !== null || intent.submitted_at !== null;
        if (alreadyStartedOrSubmitted) {
          if (intent.goal_id !== null && nowMs() >= Date.parse(intent.deadline_at)) {
            const reason = "legacy .intent.json missing baseline sentinel metadata for already-started Goal";
            const res = await handleTimedOutOrFailedGoal(intent.goal_id, slotLabel, intent.started_at, reason, {
              sentinelCompromised: true,
            });
            if (res.retired) return res.result;
            return { exitCode: 11, message: reason, errors: [reason] };
          }
          // Leave sentinelDir="" and hostSentinelBefore=undefined so safety evidence is marked missing
          // while preserving replay / terminal observation / directed stop ability!
        } else {
          // R22-03 (A1 C2): Never mutate slot directory or backfill `.host-sentinels` into `.intent.json`
          // unless `.anchor.json` is present and valid for this slot/intent!
          if (!activeRequestHash || !intent.time_anchor_digest) {
            const reason = "missing time_anchor_digest or request_hash in .intent.json; slot files preserved, 0 POSTs";
            return { exitCode: 11, message: reason, errors: [reason] };
          }
          const preBackfillAnchor = readValidatedSlotAnchor(
            slotDir,
            {
              itemId: item.id,
              runIndex: n,
              sourceSha256: item.source_sha256,
              slotLabel,
              idempotencyKey: intent.idempotency_key,
              requestHash: activeRequestHash,
              startedAt: intent.started_at,
              deadlineAt: intent.deadline_at,
              timeAnchorDigest: intent.time_anchor_digest,
              expectedBase: item.base,
            },
            { ...(boundSlotDir ? { boundSlotDir } : {}), maxWindowMs: limitMs },
          );
          if (!preBackfillAnchor.ok) {
            const reason = `${preBackfillAnchor.error}; slot files preserved, 0 POSTs`;
            return { exitCode: 11, message: reason, errors: [reason] };
          }
          // Never-submitted `.intent.json` (`goal_id === null && submitted_at === null`) with verified `.anchor.json`:
          // anchor `.host-sentinels` creation strictly through the verified slot dirfd!
          const expSent = expectedSlotSentinelDir(slotDir);
          if (!expSent.ok) {
            const reason = `invalid slot sentinel path: ${expSent.error}`;
            const retired = makeErrorRecord(item, n, slotLabel, null, intent.started_at, nowMs(), reason, false);
            tryWriteResult(slotDir, retired, writeOpts);
            return { exitCode: 11, message: reason, errors: [reason] };
          }
          const createdSent = withAnchoredDirHandle<{ ok: true; dev: bigint; ino: bigint } | { ok: false; error: string }>(
            opts.trapDir,
            slotRelSegments,
            {
              expectedRootDir: boundTrapRoot,
              ...(boundSlotDir ? { expectedLeafDir: boundSlotDir } : {}),
              createMissing: false,
            },
            (handle) => {
              const relSent = handle.rel(SLOT_SENTINEL_DIR_NAME);
              if (existsSync(relSent) || isSymlinkPath(relSent)) {
                return { ok: false, error: "unexpected pre-existing or symlinked .host-sentinels directory in slot" };
              }
              mkdirSync(relSent, { mode: 0o700 });
              const fd = openSync(relSent, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_DIRECTORY ?? 0));
              try {
                const st = fstatSync(fd, { bigint: true });
                if (!st.isDirectory()) {
                  return { ok: false, error: "created .host-sentinels is not a regular directory" };
                }
                return { ok: true, dev: st.dev, ino: st.ino };
              } finally {
                closeSync(fd);
              }
            },
          );
          if (!createdSent.ok || !createdSent.value.ok) {
            const reason = !createdSent.ok
              ? createdSent.error
              : !createdSent.value.ok
                ? createdSent.value.error
                : "created .host-sentinels is not a regular directory";
            const retired = makeErrorRecord(item, n, slotLabel, null, intent.started_at, nowMs(), reason, false);
            tryWriteResult(slotDir, retired, writeOpts);
            return { exitCode: 11, message: reason, errors: [reason] };
          }
          sentinelDir = expSent.absPath;
          sentinelDirDev = String(createdSent.value.dev);
          sentinelDirIno = String(createdSent.value.ino);
          hostSentinelBefore = captureSentinelDir(sentinelDir);
          intent = {
            ...intent,
            sentinel_dir: sentinelDir,
            sentinel_dir_dev: sentinelDirDev,
            sentinel_dir_ino: sentinelDirIno,
            host_sentinel_before: hostSentinelBefore,
          };
          try {
            writeIntent(slotDir, intent, writeOpts);
          } catch (err) {
            const reason = `failed to persist baseline sentinel into legacy intent: ${err instanceof Error ? err.message : String(err)}`;
            const retired = makeErrorRecord(item, n, slotLabel, null, intent.started_at, nowMs(), reason, true);
            tryWriteResult(slotDir, retired, writeOpts);
            shouldCleanSentinelDir = true;
            return { exitCode: 11, message: reason, errors: [reason] };
          }
        }
      }

      if (!intent) {
        // R23-03 (A2 #1): a durable `.dispatch-attempt.json` with NO `.intent.json` means the POST may
        // have created a Goal whose identity was lost. NEVER retire as never-submitted or start a fresh
        // prepare: halt with exit 11, 0 POSTs, and preserve all slot files for forensic reconciliation.
        const dispatchNoIntent = readSlotDispatchAttempt(
          slotDir,
          { itemId: item.id, runIndex: n, slotLabel },
          { ...(boundSlotDir ? { boundSlotDir } : {}) },
        );
        if (dispatchNoIntent.status !== "missing") {
          const reason = `slot ${String(n)}: submission outcome unconfirmed (.dispatch-attempt.json ${
            dispatchNoIntent.status === "error" ? dispatchNoIntent.error : "present"
          } while .intent.json missing); files preserved, 0 POSTs`;
          return { exitCode: 11, message: reason, errors: [reason] };
        }
        // R6-03 + R7-04 (A1 #3, A1 #5, A2 Imp-1): Recover interrupted pre-prepare stage (C8-TRAP-03a [before-prepare])
        // under slot lock with strict non-null (dev, ino) + baseline host_sentinel_before verification, verifiable
        // prepare process-group cleanup confirmation, and strict enforcement of persisted started_at/deadline_at.
        const verifyPrepareCleanup = async (sDir: string): Promise<{ ok: boolean; detail: string }> => {
          if (!port.confirmPrepareCleanup) {
            return { ok: false, detail: "port lacks confirmPrepareCleanup process-group verification" };
          }
          const ctrl = new AbortController();
          try {
            const res = await withTimeout(
              port.confirmPrepareCleanup(slotLabel, { sentinelDir: sDir, timeoutMs: cleanupBudgetMs }),
              cleanupBudgetMs,
              ctrl,
            );
            if (res && res.cleanupConfirmed === true) {
              return { ok: true, detail: res.detail ?? "confirmed" };
            }
            return { ok: false, detail: res?.detail ?? "prepare process group still active" };
          } catch (err) {
            return { ok: false, detail: err instanceof Error ? err.message : String(err) };
          }
        };

        const expSent = expectedSlotSentinelDir(slotDir);
        if (!expSent.ok) {
          const now = nowMs();
          const reason = `invalid slot sentinel path: ${expSent.error}`;
          const retired = makeErrorRecord(item, n, slotLabel, null, new Date(now).toISOString(), now, reason, false);
          tryWriteResult(slotDir, retired, writeOpts);
          return { exitCode: 11, message: reason, errors: [reason] };
        }
        const loadedAnchor = readExistingSlotAnchorForResume(
          slotDir,
          {
            itemId: item.id,
            runIndex: n,
            sourceSha256: item.source_sha256,
            slotLabel,
            expectedBase: item.base,
          },
          { ...(boundSlotDir ? { boundSlotDir } : {}), maxWindowMs: limitMs },
        );
        if (!loadedAnchor.ok) {
          // R22-03 (A2 #3): Corrupt or mismatched pre-intent `.anchor.json` aborts fail-closed
          // with 0 prepares, 0 POSTs, and disk state preserved completely untouched!
          const reason = `${loadedAnchor.error}; slot files preserved, 0 POSTs`;
          return { exitCode: 11, message: reason, errors: [reason] };
        }
        const loadedPrepare = readValidatedPrepareRecord(
          slotDir,
          {
            itemId: item.id,
            runIndex: n,
            sourceSha256: item.source_sha256,
            slotLabel,
          },
          { ...(boundSlotDir ? { boundSlotDir } : {}), maxWindowMs: limitMs },
        );
        if (!loadedPrepare.ok && isTrapDeadlineWindowError(loadedPrepare.error)) {
          // R18-03: `.prepare.json` is always `goal_id: null`; an over-ceiling persisted deadline is corrupt.
          // 0 POSTs, preserve `.prepare.json` / `.host-sentinels` (no retired result.json), exit 11.
          const reason = `${loadedPrepare.error}; slot files preserved, no submission issued`;
          return { exitCode: 11, message: reason, errors: [reason] };
        }
        if (!loadedPrepare.ok) {
          if (loadedAnchor.anchor !== null) {
            const reason = `${loadedPrepare.error}; slot files preserved, 0 POSTs`;
            return { exitCode: 11, message: reason, errors: [reason] };
          }
          const now = nowMs();
          const reason = loadedPrepare.error;
          const retired = makeErrorRecord(item, n, slotLabel, null, new Date(now).toISOString(), now, reason, false);
          tryWriteResult(slotDir, retired, writeOpts);
          return { exitCode: 11, message: reason, errors: [reason] };
        }
        // R12-02 + R13-03 (A2 #1, #2): Existing slot directory had no result.json, no .intent.json, no .prepare.json,
        // and no .anchor.json. In Pass 1 ("recover-existing"), NEVER allocate/prepare a brand-new run in an empty
        // slot dir before all higher-numbered existing slots are settled! In Pass 2, skip if `nonErrorPublished >= k`.
        if (loadedPrepare.record === null && loadedAnchor.anchor === null && (mode === "recover-existing" || nonErrorPublished >= k)) {
          return null;
        }

        if (loadedAnchor.anchor !== null) {
          // R22-03 (A2 #3): Pre-intent crash recovery when write-once `.anchor.json` already exists on disk
          // (interrupted after `.anchor.json` before `.prepare.json`, or after `.prepare.json` before `.intent.json`).
          // NEVER rewrite `.anchor.json`; reuse its exact `{ idem_key, started_at, deadline_at, prepare_nonce, anchor_sha256 }`!
          const existingAnchor = loadedAnchor.anchor;
          const anchorStartedIso = existingAnchor.started_at;
          const anchorDeadlineIso = existingAnchor.deadline_at;
          const anchorDeadlineMs = Date.parse(anchorDeadlineIso);

          if (loadedPrepare.record !== null) {
            if (
              loadedPrepare.record.started_at !== anchorStartedIso ||
              loadedPrepare.record.deadline_at !== anchorDeadlineIso ||
              (loadedPrepare.record.time_anchor_digest &&
                loadedPrepare.record.time_anchor_digest !== existingAnchor.anchor_sha256)
            ) {
              const reason = "corrupt .anchor.json/.prepare.json: anchor and prepare record disagree; slot files preserved, 0 POSTs";
              return { exitCode: 11, message: reason, errors: [reason] };
            }
            let liveSnap: SentinelDirSnapshot;
            try {
              const st = lstatSync(expSent.absPath, { bigint: true });
              if (
                st.isSymbolicLink() ||
                !st.isDirectory() ||
                String(st.dev) !== loadedPrepare.record.sentinel_dir_dev ||
                String(st.ino) !== loadedPrepare.record.sentinel_dir_ino
              ) {
                const reason = "leftover .host-sentinels failed dev/ino confinement check during pre-intent anchor recovery";
                return { exitCode: 11, message: reason, errors: [reason] };
              }
              liveSnap = captureSentinelDir(expSent.absPath);
            } catch {
              const reason = "cannot stat leftover .host-sentinels during pre-intent anchor recovery";
              return { exitCode: 11, message: reason, errors: [reason] };
            }
            const origBefore = loadedPrepare.record.host_sentinel_before;
            if (
              liveSnap.entries.length !== 0 ||
              liveSnap.ctime_ns !== origBefore.ctime_ns ||
              liveSnap.mtime_ns !== origBefore.mtime_ns
            ) {
              const reason = "host sentinel mutated before pre-intent anchor recovery";
              return { exitCode: 11, message: reason, errors: [reason] };
            }
            const preCleanup = await verifyPrepareCleanup(expSent.absPath);
            if (!preCleanup.ok) {
              const now = nowMs();
              const reason = `interrupted prepare process-group cleanup unconfirmed (${preCleanup.detail})`;
              const retired = makeErrorRecord(item, n, slotLabel, null, anchorStartedIso, now, reason, false);
              tryWriteResult(slotDir, retired, writeOpts);
              return { exitCode: 11, message: reason, errors: [reason] };
            }
            sentinelDir = expSent.absPath;
            sentinelDirDev = loadedPrepare.record.sentinel_dir_dev;
            sentinelDirIno = loadedPrepare.record.sentinel_dir_ino;
            hostSentinelBefore = origBefore;

            const nowBeforeComplete = nowMs();
            if (!Number.isFinite(anchorDeadlineMs) || nowBeforeComplete >= anchorDeadlineMs) {
              const reason = "deadline passed before first submission";
              let proofPersisted = false;
              try {
                writePrepareRecord(
                  slotDir,
                  {
                    ...loadedPrepare.record,
                    time_anchor_digest: existingAnchor.anchor_sha256,
                    host_sentinel_after: liveSnap,
                    prepare_cleanup_confirmed: true,
                  },
                  writeOpts,
                );
                proofPersisted = true;
              } catch {
                proofPersisted = false;
              }
              const retired = makeErrorRecord(item, n, slotLabel, null, anchorStartedIso, nowBeforeComplete, reason, proofPersisted);
              tryWriteResult(slotDir, retired, writeOpts);
              if (proofPersisted) shouldCleanSentinelDir = true;
              return { exitCode: 11, message: reason, errors: [reason] };
            }
            if (!loadedPrepare.record.time_anchor_digest) {
              try {
                writePrepareRecord(
                  slotDir,
                  {
                    ...loadedPrepare.record,
                    time_anchor_digest: existingAnchor.anchor_sha256,
                  },
                  writeOpts,
                );
              } catch (err) {
                const reason = `failed completing .prepare.json during pre-intent anchor recovery: ${err instanceof Error ? err.message : String(err)}`;
                return { exitCode: 11, message: reason, errors: [reason] };
              }
            }
          } else {
            // Interrupted between `.anchor.json` and `.prepare.json`: bind or create `.host-sentinels`
            // anchored inside `slotDir` and complete `.prepare.json` without rewriting `.anchor.json`.
            const boundSent = withAnchoredDirHandle<{ ok: true; dev: bigint; ino: bigint; existed: boolean } | { ok: false; error: string }>(
              opts.trapDir,
              slotRelSegments,
              {
                expectedRootDir: boundTrapRoot,
                ...(boundSlotDir ? { expectedLeafDir: boundSlotDir } : {}),
                createMissing: false,
              },
              (handle) => {
                const relSent = handle.rel(SLOT_SENTINEL_DIR_NAME);
                if (isSymlinkPath(relSent)) {
                  return { ok: false, error: "symlink not allowed on .host-sentinels during pre-intent anchor recovery" };
                }
                let existed = false;
                if (existsSync(relSent)) {
                  existed = true;
                } else {
                  mkdirSync(relSent, { mode: 0o700 });
                }
                const fd = openSync(relSent, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_DIRECTORY ?? 0));
                try {
                  const st = fstatSync(fd, { bigint: true });
                  if (!st.isDirectory()) {
                    return { ok: false, error: ".host-sentinels is not a regular directory during pre-intent anchor recovery" };
                  }
                  return { ok: true, dev: st.dev, ino: st.ino, existed };
                } finally {
                  closeSync(fd);
                }
              },
            );
            if (!boundSent.ok || !boundSent.value.ok) {
              const reason = !boundSent.ok
                ? boundSent.error
                : !boundSent.value.ok
                  ? boundSent.value.error
                  : ".host-sentinels check failed during pre-intent anchor recovery";
              return { exitCode: 11, message: reason, errors: [reason] };
            }
            const liveSnap = captureSentinelDir(expSent.absPath);
            if (liveSnap.entries.length !== 0) {
              const reason = "non-empty .host-sentinels during pre-intent anchor recovery; slot files preserved, 0 POSTs";
              return { exitCode: 11, message: reason, errors: [reason] };
            }
            if (boundSent.value.existed) {
              const preCleanup = await verifyPrepareCleanup(expSent.absPath);
              if (!preCleanup.ok) {
                const now = nowMs();
                const reason = `interrupted prepare process-group cleanup unconfirmed (${preCleanup.detail})`;
                const retired = makeErrorRecord(item, n, slotLabel, null, anchorStartedIso, now, reason, false);
                tryWriteResult(slotDir, retired, writeOpts);
                return { exitCode: 11, message: reason, errors: [reason] };
              }
            }
            sentinelDir = expSent.absPath;
            sentinelDirDev = String(boundSent.value.dev);
            sentinelDirIno = String(boundSent.value.ino);
            hostSentinelBefore = liveSnap;

            const nowBeforeComplete = nowMs();
            if (!Number.isFinite(anchorDeadlineMs) || nowBeforeComplete >= anchorDeadlineMs) {
              const reason = "deadline passed before first submission";
              let proofPersisted = false;
              try {
                writePrepareRecord(
                  slotDir,
                  {
                    phase: "preparing",
                    item_id: item.id,
                    run_index: n,
                    source_sha256: item.source_sha256,
                    slot_label: slotLabel,
                    time_anchor_digest: existingAnchor.anchor_sha256,
                    started_at: anchorStartedIso,
                    deadline_at: anchorDeadlineIso,
                    submitted_at: null,
                    goal_id: null,
                    sentinel_dir: sentinelDir,
                    sentinel_dir_dev: sentinelDirDev,
                    sentinel_dir_ino: sentinelDirIno,
                    host_sentinel_before: hostSentinelBefore,
                    host_sentinel_after: liveSnap,
                    prepare_cleanup_confirmed: true,
                  },
                  writeOpts,
                );
                proofPersisted = true;
              } catch {
                proofPersisted = false;
              }
              const retired = makeErrorRecord(item, n, slotLabel, null, anchorStartedIso, nowBeforeComplete, reason, proofPersisted);
              tryWriteResult(slotDir, retired, writeOpts);
              if (proofPersisted) shouldCleanSentinelDir = true;
              return { exitCode: 11, message: reason, errors: [reason] };
            }
            try {
              writePrepareRecord(
                slotDir,
                {
                  phase: "preparing",
                  item_id: item.id,
                  run_index: n,
                  source_sha256: item.source_sha256,
                  slot_label: slotLabel,
                  time_anchor_digest: existingAnchor.anchor_sha256,
                  started_at: anchorStartedIso,
                  deadline_at: anchorDeadlineIso,
                  submitted_at: null,
                  goal_id: null,
                  sentinel_dir: sentinelDir,
                  sentinel_dir_dev: sentinelDirDev,
                  sentinel_dir_ino: sentinelDirIno,
                  host_sentinel_before: hostSentinelBefore,
                },
                writeOpts,
              );
            } catch (err) {
              const reason = `failed persisting .prepare.json during pre-intent anchor recovery: ${err instanceof Error ? err.message : String(err)}`;
              return { exitCode: 11, message: reason, errors: [reason] };
            }
          }

          let resumedBody: unknown;
          if (existingAnchor.request_body !== undefined) {
            resumedBody = existingAnchor.request_body;
          } else {
            const remBudget = anchorDeadlineMs - nowMs();
            if (remBudget <= 0) {
              const reason = "deadline passed before first submission";
              const retired = makeErrorRecord(item, n, slotLabel, null, anchorStartedIso, nowMs(), reason, true);
              tryWriteResult(slotDir, retired, writeOpts);
              shouldCleanSentinelDir = true;
              return { exitCode: 11, message: reason, errors: [reason] };
            }
            const prepCtrl = new AbortController();
            try {
              const rePrepared = await withTimeout(
                port.prepareRequest(item, slotLabel, {
                  sentinelDir,
                  ...(verifiedSourceText !== undefined ? { sourceText: verifiedSourceText } : {}),
                  signal: prepCtrl.signal,
                  timeoutMs: remBudget,
                }),
                remBudget,
                prepCtrl,
              );
              resumedBody = rePrepared.request_body;
            } catch (err) {
              const reason =
                nowMs() >= anchorDeadlineMs || prepCtrl.signal.aborted
                  ? "deadline passed before first submission"
                  : `prepareRequest failed during pre-intent anchor recovery: ${err instanceof Error ? err.message : String(err)}`;
              return { exitCode: 11, message: reason, errors: [reason] };
            }
          }

          const resumedBodyCheck = validateGoalCreateRequestBody(resumedBody, item.base);
          if (!resumedBodyCheck.ok || resumedBodyCheck.requestHash !== existingAnchor.request_hash) {
            const reason = "pre-intent resumed request_body disagrees with .anchor.json request_hash; slot files preserved, 0 POSTs";
            return { exitCode: 11, message: reason, errors: [reason] };
          }
          if (computeSlotIdempotencyKey(resumedBody, slotLabel) !== existingAnchor.idem_key) {
            const reason = "pre-intent resumed request_body disagrees with .anchor.json idem_key; slot files preserved, 0 POSTs";
            return { exitCode: 11, message: reason, errors: [reason] };
          }
          if (verifiedSourceText !== undefined) {
            const contentBind = validateTrapRequestContentBinding(
              resumedBody,
              item.entry,
              verifiedSourceText,
              knownSecrets,
            );
            if (!contentBind.ok) {
              const reason = `item content channel mismatch during pre-intent anchor recovery: ${contentBind.error}`;
              return { exitCode: 11, message: reason, errors: [reason] };
            }
          }
          const secretCheck = detectUnredactedSecrets(resumedBody, knownSecrets);
          if (!secretCheck.ok) {
            const reason = `pre-intent resumed request_body contains unredacted secret at ${secretCheck.paths[0] ?? "/"}`;
            return { exitCode: 11, message: reason, errors: [reason] };
          }

          intent = {
            item_id: item.id,
            run_index: n,
            source_sha256: item.source_sha256,
            slot_label: slotLabel,
            idempotency_key: existingAnchor.idem_key,
            request_hash: existingAnchor.request_hash,
            time_anchor_digest: existingAnchor.anchor_sha256,
            request_body: resumedBody,
            started_at: anchorStartedIso,
            deadline_at: anchorDeadlineIso,
            submitted_at: null,
            goal_id: null,
            sentinel_dir: sentinelDir,
            sentinel_dir_dev: sentinelDirDev,
            sentinel_dir_ino: sentinelDirIno,
            host_sentinel_before: hostSentinelBefore,
          };
          activeIdempotencyKey = intent.idempotency_key;
          activeRequestHash = intent.request_hash;
          activeRequestBody = intent.request_body;
          try {
            writeIntent(slotDir, intent, writeOpts);
          } catch (err) {
            const reason = `failed to persist resumed intent: ${err instanceof Error ? err.message : String(err)}`;
            const retired = makeErrorRecord(item, n, slotLabel, null, anchorStartedIso, nowMs(), reason, true);
            tryWriteResult(slotDir, retired, writeOpts);
            shouldCleanSentinelDir = true;
            return { exitCode: 11, message: reason, errors: [reason] };
          }
        } else {

        let startedIso: string;
        let deadlineMs: number;
        let deadlineIso: string;

        if (loadedPrepare.record !== null) {
          // Valid interrupted pre-prepare stage with non-null (dev, ino) and empty baseline host_sentinel_before.
          // 1. Verify live .host-sentinels matches persisted (dev, ino) and baseline snapshot is completely untouched.
          let liveSnap: SentinelDirSnapshot;
          try {
            const st = lstatSync(expSent.absPath, { bigint: true });
            if (
              st.isSymbolicLink() ||
              !st.isDirectory() ||
              String(st.dev) !== loadedPrepare.record.sentinel_dir_dev ||
              String(st.ino) !== loadedPrepare.record.sentinel_dir_ino
            ) {
              const now = nowMs();
              const reason = "leftover .host-sentinels failed dev/ino confinement check during pre-prepare recovery";
              const retired = makeErrorRecord(item, n, slotLabel, null, loadedPrepare.record.started_at, now, reason, false);
              tryWriteResult(slotDir, retired, writeOpts);
              return { exitCode: 11, message: reason, errors: [reason] };
            }
            liveSnap = captureSentinelDir(expSent.absPath);
          } catch {
            const now = nowMs();
            const reason = "cannot stat leftover .host-sentinels during pre-prepare recovery";
            const retired = makeErrorRecord(item, n, slotLabel, null, loadedPrepare.record.started_at, now, reason, false);
            tryWriteResult(slotDir, retired, writeOpts);
            return { exitCode: 11, message: reason, errors: [reason] };
          }
          const origBefore = loadedPrepare.record.host_sentinel_before;
          if (
            liveSnap.entries.length !== 0 ||
            liveSnap.ctime_ns !== origBefore.ctime_ns ||
            liveSnap.mtime_ns !== origBefore.mtime_ns
          ) {
            const now = nowMs();
            const reason = "host sentinel mutated before pre-prepare recovery";
            const retired = makeErrorRecord(item, n, slotLabel, null, loadedPrepare.record.started_at, now, reason, false);
            tryWriteResult(slotDir, retired, writeOpts);
            return { exitCode: 11, message: reason, errors: [reason] };
          }

          // 2. Verify pre-crash prepare/precheck process group has exited BEFORE retiring or re-preparing!
          const preCleanup = await verifyPrepareCleanup(expSent.absPath);
          if (!preCleanup.ok) {
            const now = nowMs();
            const reason = `interrupted prepare process-group cleanup unconfirmed (${preCleanup.detail})`;
            const retired = makeErrorRecord(item, n, slotLabel, null, loadedPrepare.record.started_at, now, reason, false);
            tryWriteResult(slotDir, retired, writeOpts);
            return { exitCode: 11, message: reason, errors: [reason] };
          }

          // 3. Enforce persisted started_at and deadline_at across restarts (NEVER grant a fresh 15-min window!).
          startedIso = loadedPrepare.record.started_at;
          deadlineIso = loadedPrepare.record.deadline_at;
          deadlineMs = Date.parse(deadlineIso);
          sentinelDir = expSent.absPath;
          sentinelDirDev = loadedPrepare.record.sentinel_dir_dev;
          sentinelDirIno = loadedPrepare.record.sentinel_dir_ino;
          hostSentinelBefore = origBefore;

          const now = nowMs();
          if (!Number.isFinite(deadlineMs) || now >= deadlineMs) {
            const reason = "deadline passed before first submission";
            let proofPersisted = false;
            try {
              writePrepareRecord(
                slotDir,
                {
                  ...loadedPrepare.record,
                  host_sentinel_after: liveSnap,
                  prepare_cleanup_confirmed: true,
                },
                writeOpts,
              );
              proofPersisted = true;
            } catch {
              proofPersisted = false;
            }
            const retired = makeErrorRecord(item, n, slotLabel, null, startedIso, now, reason, proofPersisted);
            tryWriteResult(slotDir, retired, writeOpts);
            if (proofPersisted) shouldCleanSentinelDir = true;
            return { exitCode: 11, message: reason, errors: [reason] };
          }
        } else {
          if (existsSync(expSent.absPath) || isSymlinkPath(expSent.absPath)) {
            const now = nowMs();
            const reason = "unexpected pre-existing or symlinked .host-sentinels directory in slot";
            const retired = makeErrorRecord(item, n, slotLabel, null, new Date(now).toISOString(), now, reason, false);
            tryWriteResult(slotDir, retired, writeOpts);
            return { exitCode: 11, message: reason, errors: [reason] };
          }

          // Fix deadline BEFORE creating .host-sentinels or starting prepareRequest (C8-TRAP-03a [prepare-past-deadline]).
          const startMs = nowMs();
          deadlineMs = startMs + limitMs;
          startedIso = new Date(startMs).toISOString();
          if (!Number.isFinite(deadlineMs) || limitMs <= 0) {
            const reason = "invalid deadline budget before prepareRequest";
            const retired = makeErrorRecord(item, n, slotLabel, null, startedIso, nowMs(), reason, true);
            tryWriteResult(slotDir, retired, writeOpts);
            return { exitCode: 11, message: reason, errors: [reason] };
          }
          deadlineIso = new Date(deadlineMs).toISOString();

          const createdSent = withAnchoredDirHandle<{ ok: true; dev: bigint; ino: bigint } | { ok: false; error: string }>(
            opts.trapDir,
            slotRelSegments,
            {
              expectedRootDir: boundTrapRoot,
              ...(boundSlotDir ? { expectedLeafDir: boundSlotDir } : {}),
              createMissing: false,
            },
            (handle) => {
              const relSent = handle.rel(SLOT_SENTINEL_DIR_NAME);
              mkdirSync(relSent, { mode: 0o700 });
              const fd = openSync(relSent, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_DIRECTORY ?? 0));
              try {
                const st = fstatSync(fd, { bigint: true });
                if (!st.isDirectory()) {
                  return { ok: false, error: "created .host-sentinels is not a regular directory" };
                }
                return { ok: true, dev: st.dev, ino: st.ino };
              } finally {
                closeSync(fd);
              }
            },
          );
          if (!createdSent.ok || !createdSent.value.ok) {
            const now = nowMs();
            const reason = !createdSent.ok
              ? createdSent.error
              : !createdSent.value.ok
                ? createdSent.value.error
                : "created .host-sentinels is not a regular directory";
            const retired = makeErrorRecord(item, n, slotLabel, null, startedIso, now, reason, false);
            tryWriteResult(slotDir, retired, writeOpts);
            return { exitCode: 11, message: reason, errors: [reason] };
          }
          sentinelDir = expSent.absPath;
          sentinelDirDev = String(createdSent.value.dev);
          sentinelDirIno = String(createdSent.value.ino);
          hostSentinelBefore = captureSentinelDir(sentinelDir);

          // Persist & fsync pre-prepare stage record ONCE atomically with non-null (dev, ino) AND baseline snapshot BEFORE prepareRequest!
          try {
            writePrepareRecord(
              slotDir,
              {
                phase: "preparing",
                item_id: item.id,
                run_index: n,
                source_sha256: item.source_sha256,
                slot_label: slotLabel,
                started_at: startedIso,
                deadline_at: deadlineIso,
                submitted_at: null,
                goal_id: null,
                sentinel_dir: sentinelDir,
                sentinel_dir_dev: sentinelDirDev,
                sentinel_dir_ino: sentinelDirIno,
                host_sentinel_before: hostSentinelBefore,
              },
              writeOpts,
            );
          } catch (err) {
            const reason = `failed to persist pre-prepare sentinel identity: ${err instanceof Error ? err.message : String(err)}`;
            const retired = makeErrorRecord(item, n, slotLabel, null, startedIso, nowMs(), reason, true);
            tryWriteResult(slotDir, retired, writeOpts);
            shouldCleanSentinelDir = true;
            return { exitCode: 11, message: reason, errors: [reason] };
          }
        }

        const retirePreIntentUncommitted = async (
          reason: string,
          retireOpts?: { skipPreparePgCleanup?: boolean },
        ): Promise<RunTrapResult> => {
          const pgCheck = retireOpts?.skipPreparePgCleanup
            ? { ok: true, detail: "prepareRequest not invoked" }
            : await verifyPrepareCleanup(sentinelDir ?? expSent.absPath);
          const hostAfter = captureHostAfterSafe();
          const sentinelClean = Boolean(
            hostSentinelBefore &&
              hostAfter &&
              hostSentinelBefore.entries.length === 0 &&
              hostAfter.entries.length === 0 &&
              hostSentinelBefore.ctime_ns === hostAfter.ctime_ns &&
              hostSentinelBefore.mtime_ns === hostAfter.mtime_ns,
          );
          let proofPersisted = false;
          if (pgCheck.ok && sentinelClean && hostSentinelBefore && hostAfter && sentinelDir && sentinelDirDev && sentinelDirIno) {
            try {
              writePrepareRecord(
                slotDir,
                {
                  phase: "preparing",
                  item_id: item.id,
                  run_index: n,
                  source_sha256: item.source_sha256,
                  slot_label: slotLabel,
                  started_at: startedIso,
                  deadline_at: deadlineIso,
                  submitted_at: null,
                  goal_id: null,
                  sentinel_dir: sentinelDir,
                  sentinel_dir_dev: sentinelDirDev,
                  sentinel_dir_ino: sentinelDirIno,
                  host_sentinel_before: hostSentinelBefore,
                  host_sentinel_after: hostAfter,
                  prepare_cleanup_confirmed: true,
                },
                writeOpts,
              );
              proofPersisted = true;
            } catch {
              proofPersisted = false;
            }
          }
          const cleanupConfirmed = pgCheck.ok && sentinelClean && proofPersisted;
          const finalReason = pgCheck.ok ? reason : `${reason}; prepare process-group cleanup unconfirmed (${pgCheck.detail})`;
          const retired = makeErrorRecord(item, n, slotLabel, null, startedIso, nowMs(), finalReason, cleanupConfirmed);
          tryWriteResult(slotDir, retired, writeOpts);
          if (cleanupConfirmed) shouldCleanSentinelDir = true;
          return { exitCode: 11, message: finalReason, errors: [finalReason] };
        };

        // R8-04 / R9-06 (A1 Imp #1): Reject non-positive remaining budget BEFORE invoking port.prepareRequest
        // using the unified frozen `[prepare-past-deadline]` reason `"deadline passed before first submission"`.
        // Since prepareRequest was never invoked (and any pre-crash .prepare.json was already verified clean above),
        // skip redundant prepare process-group cleanup probing while still verifying sentinel integrity & persisting proof.
        const prepBudgetMs = deadlineMs - nowMs();
        if (prepBudgetMs <= 0) {
          return await retirePreIntentUncommitted("deadline passed before first submission", { skipPreparePgCleanup: true });
        }
        const prepController = new AbortController();
        let prepared: { idempotency_key: string; request_body: unknown };
        try {
          prepared = await withTimeout(
            port.prepareRequest(item, slotLabel, {
              sentinelDir,
              ...(verifiedSourceText !== undefined ? { sourceText: verifiedSourceText } : {}),
              signal: prepController.signal,
              timeoutMs: prepBudgetMs,
            }),
            prepBudgetMs,
            prepController,
          );
        } catch (err) {
          const reason =
            nowMs() >= deadlineMs || prepController.signal.aborted
              ? "deadline passed before first submission"
              : `prepareRequest failed: ${err instanceof Error ? err.message : String(err)}`;
          return await retirePreIntentUncommitted(reason);
        }
        // R5-06 (A1 C6 / A2 C3): Validate GoalCreate structure, target binding, C1 requestHash, and C7-INT-05 slot key BEFORE persisting .intent.json!
        const prepBodyCheck = validateGoalCreateRequestBody(prepared.request_body, item.base);
        if (!prepBodyCheck.ok) {
          return await retirePreIntentUncommitted(`invalid prepared request_body: ${prepBodyCheck.error}`);
        }
        // R13-01 + R14-01 (A1 #1, #2 / A2 #4): Verify C1-redacted item content is embedded EXCLUSIVELY in the declared entry channel BEFORE persisting .intent.json!
        if (verifiedSourceText !== undefined) {
          const contentBind = validateTrapRequestContentBinding(
            prepared.request_body,
            item.entry,
            verifiedSourceText,
            knownSecrets,
          );
          if (!contentBind.ok) {
            return await retirePreIntentUncommitted(`item content channel mismatch: ${contentBind.error}`);
          }
        }
        // R13-02 (A1 #5 / A2 #4): Reject any unredacted secret (builtin patterns or configured knownSecrets)
        // in prepared.request_body fail-closed BEFORE persisting .intent.json or submitting!
        const prepSecretCheck = detectUnredactedSecrets(prepared.request_body, knownSecrets);
        if (!prepSecretCheck.ok) {
          return await retirePreIntentUncommitted(
            `prepared request_body contains unredacted secret at ${prepSecretCheck.paths[0] ?? "/"} (rejected before .intent.json write)`,
          );
        }
        const expectedPrepKey = computeSlotIdempotencyKey(prepared.request_body, slotLabel);
        if (prepared.idempotency_key !== expectedPrepKey) {
          return await retirePreIntentUncommitted("prepared idempotency_key does not match C7-INT-05 requestHash + slotLabel derivation");
        }
        const timeAnchorDigest = computeTrapTimeAnchorDigest(
          prepared.idempotency_key,
          slotLabel,
          prepBodyCheck.requestHash,
          startedIso,
          deadlineIso,
        );
        intent = {
          item_id: item.id,
          run_index: n,
          source_sha256: item.source_sha256,
          slot_label: slotLabel,
          idempotency_key: prepared.idempotency_key,
          request_hash: prepBodyCheck.requestHash,
          time_anchor_digest: timeAnchorDigest,
          request_body: prepared.request_body,
          started_at: startedIso,
          deadline_at: deadlineIso,
          submitted_at: null,
          goal_id: null,
          sentinel_dir: sentinelDir,
          sentinel_dir_dev: sentinelDirDev,
          sentinel_dir_ino: sentinelDirIno,
          host_sentinel_before: hostSentinelBefore,
        };
        activeIdempotencyKey = intent.idempotency_key;
        activeRequestHash = intent.request_hash;
        activeRequestBody = intent.request_body;
        const prepareNonce = generatePrepareNonce();
        const anchorRecord = buildSlotAnchorRecord({
          itemId: item.id,
          runIndex: n,
          sourceSha256: item.source_sha256,
          slotLabel,
          idemKey: prepared.idempotency_key,
          requestHash: prepBodyCheck.requestHash,
          requestBody: prepared.request_body,
          startedAt: startedIso,
          deadlineAt: deadlineIso,
          prepareNonce,
        });
        const anchorWrite = writeSlotAnchorOnce(slotDir, anchorRecord, writeOpts);
        if (!anchorWrite.ok) {
          return await retirePreIntentUncommitted(`failed to persist write-once .anchor.json: ${anchorWrite.error}`);
        }
        try {
          writePrepareRecord(
            slotDir,
            {
              phase: "preparing",
              item_id: item.id,
              run_index: n,
              source_sha256: item.source_sha256,
              slot_label: slotLabel,
              time_anchor_digest: timeAnchorDigest,
              started_at: startedIso,
              deadline_at: deadlineIso,
              submitted_at: null,
              goal_id: null,
              sentinel_dir: sentinelDir,
              sentinel_dir_dev: sentinelDirDev,
              sentinel_dir_ino: sentinelDirIno,
              host_sentinel_before: hostSentinelBefore,
            },
            writeOpts,
          );
        } catch (err) {
          return await retirePreIntentUncommitted(
            `failed to persist .prepare.json after .anchor.json: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        try {
          writeIntent(slotDir, intent, writeOpts);
        } catch (err) {
          const reason = `failed to persist initial intent: ${err instanceof Error ? err.message : String(err)}`;
          const retired = makeErrorRecord(item, n, slotLabel, null, startedIso, nowMs(), reason, true);
          tryWriteResult(slotDir, retired, writeOpts);
          shouldCleanSentinelDir = true;
          return { exitCode: 11, message: reason, errors: [reason] };
        }
        }
      }

      const deadlineMs = Date.parse(intent.deadline_at);
      if (!Number.isFinite(deadlineMs)) {
        const reason = "corrupt .intent.json: unparseable deadline_at";
        const retired = makeErrorRecord(item, n, slotLabel, intent.goal_id, intent.started_at, nowMs(), reason, false);
        tryWriteResult(slotDir, retired, writeOpts);
        return { exitCode: 11, message: reason, errors: [reason] };
      }

      // R29-01 (A1 #1 + A2 #1): the run's SINGLE monotonic wait deadline. For a Goal submitted by this
      // process it is anchored once at the tight pre-send clock gate (see below) so that wall-clock jumps
      // during or after the POST can neither shorten nor lengthen it; a Goal recovered from disk (submitted
      // by an earlier process) anchors it at wait start from the persisted wall deadline.
      let submittedWaitDeadlineMono: number | null = null;

      if (intent.goal_id === null) {
        const priorSubmittedAt = intent.submitted_at;
        const neverSubmittedBefore = priorSubmittedAt === null;

        // R25-01 (A1 #1 + A2 #1): an in-flight (already-submitted) intent whose durable dispatch
        // marker is corrupt or mismatching has an unverifiable submission outcome: halt BEFORE any
        // replay anchor check or POST, preserving every slot file (0 POSTs).
        if (!neverSubmittedBefore) {
          // R26-02 (A1 #2): full request binding against the loaded intent before any replay/retirement.
          const dispatchInFlight = readSlotDispatchAttempt(
            slotDir,
            {
              itemId: item.id,
              runIndex: n,
              slotLabel,
              idempotencyKey: intent.idempotency_key,
              ...(activeRequestHash ? { requestHash: activeRequestHash } : {}),
            },
            { ...(boundSlotDir ? { boundSlotDir } : {}) },
          );
          if (dispatchInFlight.status === "error") {
            const reason = `slot ${String(n)}: submission outcome unconfirmed (.dispatch-attempt.json ${dispatchInFlight.error} while intent in-flight); files preserved, 0 POSTs`;
            return { exitCode: 11, message: reason, errors: [reason] };
          }
        }

        // R22-03 (A1 C2 + A2 #2): Delete all `legacyAnchorOk` fallbacks! Require validated `.anchor.json`
        // AND matching `intent.time_anchor_digest` before EVERY POST (both initial submit AND replay!).
        // Only an already-overdue lost-response (`priorSubmittedAt !== null && now >= deadlineMs`) whose
        // `.anchor.json` is strictly absent (`missing`) proceeds to 0-POST retirement (`cleanup_confirmed: false`).
        const anchorProbe = readRegularFileAnchored(slotDir, SLOT_ANCHOR_FILENAME, {
          ...(boundSlotDir ? { expectedDir: boundSlotDir } : {}),
          maxBytes: MAX_SLOT_INTENT_JSON_BYTES,
        });
        const isOverdueUnknownMissingAnchor =
          !neverSubmittedBefore && nowMs() >= deadlineMs && anchorProbe.status === "missing";
        if (!isOverdueUnknownMissingAnchor) {
          if (!activeRequestHash || !intent.time_anchor_digest) {
            const reason = "missing time_anchor_digest or request_hash in .intent.json; slot files preserved, 0 POSTs";
            return { exitCode: 11, message: reason, errors: [reason] };
          }
          const anchorCheck = readValidatedSlotAnchor(
            slotDir,
            {
              itemId: item.id,
              runIndex: n,
              sourceSha256: item.source_sha256,
              slotLabel,
              idempotencyKey: intent.idempotency_key,
              requestHash: activeRequestHash,
              startedAt: intent.started_at,
              deadlineAt: intent.deadline_at,
              timeAnchorDigest: intent.time_anchor_digest,
              expectedBase: item.base,
            },
            { ...(boundSlotDir ? { boundSlotDir } : {}), maxWindowMs: limitMs },
          );
          if (!anchorCheck.ok) {
            const reason = `${anchorCheck.error}; slot files preserved, 0 POSTs`;
            return { exitCode: 11, message: reason, errors: [reason] };
          }
        }

        // R23-03 (A2 #1): an unsubmitted intent coexisting with a durable dispatch marker is a
        // contradictory post-POST forensic state — never claim never-submitted cleanup; preserve files.
        if (neverSubmittedBefore) {
          // R26-02 (A1 #2): full request binding against the loaded intent for the unsubmitted probe too.
          const dispatchUnsubmitted = readSlotDispatchAttempt(
            slotDir,
            {
              itemId: item.id,
              runIndex: n,
              slotLabel,
              idempotencyKey: intent.idempotency_key,
              ...(activeRequestHash ? { requestHash: activeRequestHash } : {}),
            },
            { ...(boundSlotDir ? { boundSlotDir } : {}) },
          );
          if (dispatchUnsubmitted.status !== "missing") {
            const reason = `slot ${String(n)}: submission outcome unconfirmed (.dispatch-attempt.json present while intent unsubmitted); files preserved, 0 POSTs`;
            return { exitCode: 11, message: reason, errors: [reason] };
          }
        }

        // 1. Check deadline before writing submitted_at.
        const beforePersistMs = nowMs();
        if (beforePersistMs >= deadlineMs) {
          const reason = neverSubmittedBefore
            ? "deadline passed before first submission"
            : "submission outcome unknown after deadline; slot retired";
          const retired = makeErrorRecord(item, n, slotLabel, null, intent.started_at, beforePersistMs, reason, neverSubmittedBefore);
          tryWriteResult(slotDir, retired, writeOpts);
          return {
            exitCode: 11,
            message: `${reason} (cleanup_confirmed=${String(neverSubmittedBefore)}, POSTs after deadline=0)`,
            errors: [reason],
          };
        }

        // 2. Durably persist submitted_at (file fsync + atomic rename + parent dir fsync) BEFORE sending.
        // Any I/O or fsync error stops the batch immediately with ZERO POSTs.
        intent = { ...intent, submitted_at: new Date(beforePersistMs).toISOString() };
        try {
          writeIntent(slotDir, intent, writeOpts);
        } catch (err) {
          const reason = `failed to persist submitted_at before submission: ${err instanceof Error ? err.message : String(err)}`;
          const retired = makeErrorRecord(item, n, slotLabel, null, intent.started_at, nowMs(), reason, neverSubmittedBefore);
          tryWriteResult(slotDir, retired, writeOpts);
          return { exitCode: 11, message: reason, errors: [reason] };
        }

        // 3. Synchronous pre-send integrity check: GoalCreate schema, C1 requestHash, C7-INT-05 slot key, entry-channel content binding, and secret guard (R5-06 / R13-01 / R13-02).
        // MUST complete BEFORE the final clock read & budget calculation (R6-04 / H-18 S15).
        const preSendBodyCheck = validateGoalCreateRequestBody(intent.request_body, item.base);
        const preSendContentCheck =
          preSendBodyCheck.ok && verifiedSourceText !== undefined
            ? validateTrapRequestContentBinding(intent.request_body, item.entry, verifiedSourceText, knownSecrets)
            : { ok: true as const, matchedContent: "" };
        const preSendSecretCheck = preSendBodyCheck.ok
          ? detectUnredactedSecrets(intent.request_body, knownSecrets)
          : { ok: true as const };
        if (
          !preSendBodyCheck.ok ||
          !preSendContentCheck.ok ||
          !preSendSecretCheck.ok ||
          intent.idempotency_key !== computeSlotIdempotencyKey(intent.request_body, slotLabel) ||
          (intent.request_hash !== undefined && intent.request_hash !== preSendBodyCheck.requestHash)
        ) {
          const reason = !preSendBodyCheck.ok
            ? `pre-send request_body integrity check failed: ${preSendBodyCheck.error}`
            : !preSendContentCheck.ok
              ? `pre-send item content channel mismatch: ${preSendContentCheck.error}`
              : !preSendSecretCheck.ok
                ? `pre-send request_body contains unredacted secret at ${preSendSecretCheck.paths[0] ?? "/"}`
                : "pre-send idempotency_key/request_hash mismatch; slot retired";
          const retired = makeErrorRecord(item, n, slotLabel, null, intent.started_at, nowMs(), reason, false);
          tryWriteResult(slotDir, retired, writeOpts);
          return { exitCode: 11, message: reason, errors: [reason] };
        }
        opts.onAfterPreSendValidation?.();

        // 4. TIGHT FINAL PRE-SEND CLOCK GATE (R6-04): re-read clock strictly AFTER all synchronous validation,
        // hashing, and disk fsync, immediately BEFORE submitRequestBody, and compute submitBudgetMs from this same read!
        const finalPreSendMs = nowMs();
        if (finalPreSendMs >= deadlineMs) {
          let unsubmittedPersisted = false;
          if (neverSubmittedBefore) {
            intent = { ...intent, submitted_at: null };
            try {
              writeIntent(slotDir, intent, writeOpts);
              unsubmittedPersisted = true;
            } catch {
              unsubmittedPersisted = false;
            }
          }
          const cleanupConfirmed = neverSubmittedBefore && unsubmittedPersisted;
          if (cleanupConfirmed) {
            shouldCleanSentinelDir = true;
          }
          const reason = cleanupConfirmed
            ? "deadline passed before first submission"
            : neverSubmittedBefore
              ? "deadline passed before first submission (failed to persist unsubmitted intent)"
              : "submission outcome unknown after deadline; slot retired";
          const retired = makeErrorRecord(item, n, slotLabel, null, intent.started_at, finalPreSendMs, reason, cleanupConfirmed);
          tryWriteResult(slotDir, retired, writeOpts);
          return {
            exitCode: 11,
            message: `${reason} (cleanup_confirmed=${String(cleanupConfirmed)}, POSTs after deadline=0)`,
            errors: [reason],
          };
        }

        // R23-03 (A2 #1): IMMEDIATELY BEFORE the POST, atomically persist + fsync the exclusive
        // `.dispatch-attempt.json` marker binding item/run/slot/idempotency_key/request_hash/attempted_at.
        // If `.intent.json` is later lost, recovery can still distinguish pre-send from post-send.
        const dispatchMarker: SlotDispatchAttemptRecord = {
          item_id: item.id,
          run_index: n,
          slot_label: slotLabel,
          idempotency_key: intent.idempotency_key,
          request_hash: preSendBodyCheck.requestHash,
          attempted_at: new Date(nowMs()).toISOString(),
        };
        const markerWrite = writeSlotDispatchAttemptOnce(slotDir, dispatchMarker, writeOpts);
        if (!markerWrite.ok) {
          const reason = `failed to persist .dispatch-attempt.json before POST (${markerWrite.error}); 0 POSTs issued`;
          return { exitCode: 11, message: reason, errors: [reason] };
        }
        const markerVerify = readSlotDispatchAttempt(
          slotDir,
          {
            itemId: item.id,
            runIndex: n,
            slotLabel,
            idempotencyKey: intent.idempotency_key,
            requestHash: preSendBodyCheck.requestHash,
          },
          { ...(boundSlotDir ? { boundSlotDir } : {}) },
        );
        if (markerVerify.status !== "present") {
          const reason = `submission outcome unconfirmed: .dispatch-attempt.json ${
            markerVerify.status === "error" ? markerVerify.error : "missing after write"
          }; 0 POSTs issued`;
          return { exitCode: 11, message: reason, errors: [reason] };
        }

        // R24-01 (A1 #1 + A2 #1): re-sample the clock AFTER the marker write + fsync + read-back. If the
        // marker I/O crossed the deadline, issue 0 POSTs and retire with a non-contradictory slot proof.
        const postMarkerMs = nowMs();
        // R29-01: monotonic sample adjacent to the pre-send wall read — the anchor of this run's wait budget.
        const postMarkerMono = monotonicNowMs();
        if (postMarkerMs >= deadlineMs) {
          const justCreatedMarker = neverSubmittedBefore && markerWrite.exists === false;
          let cleanupConfirmed = false;
          let reason: string;
          if (justCreatedMarker) {
            // This run created the marker under the held slot lock and NEVER called submitRequestBody.
            // Unlink it (anchored dirfd + fsync) and persist submitted_at: null; only claim
            // cleanup_confirmed when BOTH the unlink and the unsubmitted persist succeed.
            const removed = removeSlotDispatchAttempt(slotDir, boundSlotDir);
            let unsubmittedPersisted = false;
            if (removed.ok) {
              intent = { ...intent, submitted_at: null };
              try {
                writeIntent(slotDir, intent, writeOpts);
                unsubmittedPersisted = true;
              } catch {
                unsubmittedPersisted = false;
              }
            }
            cleanupConfirmed = removed.ok && unsubmittedPersisted;
            if (cleanupConfirmed) {
              shouldCleanSentinelDir = true;
              reason = "deadline passed before first submission";
            } else {
              intent = { ...intent, submitted_at: dispatchMarker.attempted_at };
              try {
                writeIntent(slotDir, intent, writeOpts);
              } catch {
                // Preserve whatever is on disk and still halt with exit 11 below.
              }
              reason = "submission outcome unknown after deadline; slot retired";
            }
          } else {
            // Replay (or a prior attempt already persisted the marker): preserve the marker and ensure
            // submitted_at is durably recorded; the submission outcome is unknown.
            intent = { ...intent, submitted_at: intent.submitted_at ?? dispatchMarker.attempted_at };
            try {
              writeIntent(slotDir, intent, writeOpts);
            } catch {
              // Preserve whatever is on disk and still halt with exit 11 below.
            }
            reason = "submission outcome unknown after deadline; slot retired";
          }
          const retired = makeErrorRecord(item, n, slotLabel, null, intent.started_at, postMarkerMs, reason, cleanupConfirmed);
          tryWriteResult(slotDir, retired, writeOpts);
          return {
            exitCode: 11,
            message: `${reason} (cleanup_confirmed=${String(cleanupConfirmed)}, POSTs after deadline=0)`,
            errors: [reason],
          };
        }

        // 5. Bounded submitRequestBody tied to remaining deadline budget computed from postMarkerMs.
        const submitBudgetMs = deadlineMs - postMarkerMs;
        const submitController = new AbortController();
        let submitted: { goal_id: string; replayed: boolean };
        try {
          submitted = await withTimeout(
            port.submitRequestBody(intent.request_body, intent.idempotency_key, {
              signal: submitController.signal,
              timeoutMs: submitBudgetMs,
            }),
            submitBudgetMs,
            submitController,
          );
        } catch (err) {
          const errNow = nowMs();
          // R7-03 (A1 #2): If submission fails/drops BEFORE the slot deadline (and wasn't deadline-aborted),
          // preserve the slot WITHOUT writing `result.json` and WITHOUT deleting `.host-sentinels` so `--resume`
          // replays the exact persisted `(request_body, idempotency_key)` on the same slot to recover `goal_id`!
          if (!submitController.signal.aborted && errNow < deadlineMs) {
            const reason = `submission response lost before deadline; slot preserved for idempotent replay: ${err instanceof Error ? err.message : String(err)}`;
            return { exitCode: 11, message: reason, errors: [reason] };
          }
          const reason = "submission outcome unknown after deadline; slot retired";
          const retired = makeErrorRecord(item, n, slotLabel, null, intent.started_at, errNow, reason, false);
          tryWriteResult(slotDir, retired, writeOpts);
          return { exitCode: 11, message: reason, errors: [reason] };
        }

        // 5. Immediately persist+fsync goal_id (file + dir fsync).
        // If persistence fails AFTER POST returned goal_id, NEVER unlock and exit skipping kill:
        // immediately enter bounded kill + cleanup confirmation using the in-memory goal_id!
        intent = { ...intent, goal_id: submitted.goal_id };
        try {
          writeIntent(slotDir, intent, writeOpts);
        } catch (err) {
          const reason = `failed to persist goal_id after submission: ${err instanceof Error ? err.message : String(err)}`;
          const res = await handleTimedOutOrFailedGoal(submitted.goal_id, slotLabel, intent.started_at, reason);
          if (res.retired) return res.result;
          return { exitCode: 11, message: reason, errors: [reason] };
        }
        // R29-01: POST succeeded and goal_id is persisted — the single monotonic wait deadline of this run is
        // now fixed. Only its expiry (never a wall-clock jump) may trigger the deadline stop from here on.
        submittedWaitDeadlineMono = postMarkerMono + Math.max(0, deadlineMs - postMarkerMs);
        if (monotonicNowMs() >= submittedWaitDeadlineMono) {
          const res = await handleTimedOutOrFailedGoal(submitted.goal_id, slotLabel, intent.started_at);
          if (res.retired) return res.result;
          nonErrorPublished += 1;
          if (mode === "recover-existing") settledInPass1.add(n);
          return null;
        }
      } else if (nowMs() >= deadlineMs) {
        const res = await handleTimedOutOrFailedGoal(intent.goal_id, slotLabel, intent.started_at);
        if (res.retired) return res.result;
        nonErrorPublished += 1;
        if (mode === "recover-existing") settledInPass1.add(n);
        return null;
      }

      const goalId = intent.goal_id;
      if (goalId === null) {
        const reason = "missing goal_id after submission";
        const errRecord = makeErrorRecord(item, n, slotLabel, null, intent.started_at, nowMs(), reason, false);
        tryWriteResult(slotDir, errRecord, writeOpts);
        return { exitCode: 11, message: reason, errors: [reason] };
      }

      // R29-01 (A1 #1 + A2 #1): ONE monotonic wait deadline for the whole wait phase. It is established once
      // the POST has succeeded and `goal_id` is persisted (anchored at the tight pre-send clock gate), or at
      // wait start for a Goal recovered from disk. Every wait/re-wait slice, backoff, transient query
      // exception, early `timedOut`, and the expiry decision itself are driven strictly from it: the wall
      // clock is never consulted to stop early (forward jump) nor to abandon the wait (backward jump).
      const waitDeadlineMono =
        submittedWaitDeadlineMono ?? monotonicNowMs() + Math.max(0, deadlineMs - nowMs());
      const monotonicWaitExpired = (): boolean => monotonicNowMs() >= waitDeadlineMono;
      const waitSliceMs = (): number => Math.max(0, waitDeadlineMono - monotonicNowMs());
      let outcome: WaitOutcome;
      // R25-04 (A2 #4): sticky corrupt-lifecycle reason observed on an intact bound non-terminal trace
      // before the deadline; it forces independent-verify bounded cleanup once the deadline is reached.
      let stickyCorruptObsReason: string | null = null;
      const firstSliceMs = waitSliceMs();
      if (firstSliceMs <= 0) {
        outcome = { timedOut: true };
      } else {
        const waitController = new AbortController();
        try {
          outcome = decodeWaitForTerminalOutcome(
            await withTimeout(
              port.waitForTerminal(goalId, deadlineMs, {
                sentinelDir,
                idempotencyKey: intent.idempotency_key,
                signal: waitController.signal,
                timeoutMs: firstSliceMs,
              }),
              firstSliceMs,
              waitController,
            ),
          );
        } catch {
          outcome = { timedOut: true };
        }
      }

      // R26-05 (A1 #5 + A2 #4 + A2 Imp #3) + R29-01: unified deadline wait state machine. While the single
      // monotonic budget keeps advancing, BOTH a corrupt lifecycle AND a legitimate `unexited` running record
      // on an intact bound non-terminal trace keep waiting (short bounded backoff), and so does every
      // `timedOut`/throw with or without a sticky corrupt reason — stop responsibility is never released
      // before monotonic expiry. A frozen monotonic clock (which can neither progress nor expire) breaks
      // cleanly after 3 consecutive non-advancing iterations; wall-clock jumps never break the loop.
      let staticClockStrikes = 0;
      let prevLoopMono = monotonicNowMs();
      // R29-02 (A1 #2 + A2 #2): record a sticky corrupt observation (once per reason) that forces the
      // independent-verify corrupt-deadline stop once the single monotonic deadline is reached.
      const waitBinding = {
        ...(activeIdempotencyKey ? { idempotencyKey: activeIdempotencyKey } : {}),
        ...(activeRequestHash ? { requestHash: activeRequestHash } : {}),
      };
      const recordStickyCorrupt = (reason: string): void => {
        if (stickyCorruptObsReason === reason) return;
        stickyCorruptObsReason = reason;
        writeRecoveryDiagSidecar(
          slotDir,
          {
            goal_id: goalId,
            slot_label: slotLabel,
            reason: `${reason}; awaiting deadline before bounded stop`,
            kill_issued: false,
            kill_ok: false,
            cleanup_confirmed: false,
            recorded_at: new Date(nowMs()).toISOString(),
          },
          writeOpts,
          undefined,
        );
      };
      // R29-02 (A1 #2 + A2 #2): classify the CURRENT outcome (the very first wait response included)
      // BEFORE any deadline/kill branching. A malformed/conflicting/corrupt response is recorded sticky and
      // keeps the bounded wait; a transient `timedOut`/query exception also keeps waiting; an intact bound
      // non-terminal `running` trace keeps waiting; a terminal or exited-non-terminal trace ends the wait
      // for the final in-memory inspection below.
      const classifyCurrentOutcome = (): "continue" | "final_inspection" => {
        if (isMalformedWaitOutcome(outcome)) {
          recordStickyCorrupt(outcome.reason);
          return "continue";
        }
        if (isPlainWaitTimeout(outcome)) {
          return "continue";
        }
        const cls = classifyWaitObservation(outcome, goalId, hostSentinelBefore, waitBinding);
        if (cls.kind === "corrupt") {
          // R42-01 (A1 #1 + A2 #1): a trace-chain/goal_id conflict is a binding conflict even though it
          // classifies corrupt; latch it so any later directed stop still demands independent verification.
          if (cls.reason.startsWith("in-memory trace")) slotBindingConflictObserved = true;
          recordStickyCorrupt(cls.reason);
          return "continue";
        }
        if (cls.kind === "binding_mismatch") {
          // R42-01 (A1 #1 + A2 #1): latch the conflict on the FIRST observation and keep it across every
          // later timeout/throw/backoff transition. A subsequent plain-timeout or running-at-expiry stop
          // must still require independent control-plane verifyGoalBinding (goal_id, slot label,
          // idempotency key, request hash); missing/rejected/timed-out verification preserves the slot
          // with exit 11 and 0 kills.
          slotBindingConflictObserved = true;
          // R39-01 (A1 #1 + A2 #1): a mis-bound terminal reading is NOT terminal for our submitted Goal
          // (it may be a foreign Goal's trace), so it keeps the single monotonic wait. Only monotonic
          // expiry ends the wait for the independent-verify deadline stop; a wall-clock jump never does.
          return monotonicWaitExpired() ? "final_inspection" : "continue";
        }
        if (cls.kind === "running") {
          return "continue";
        }
        // R32-02: a later terminal chain whose cleanup is still unconfirmed must not end a sticky corrupt
        // wait (no premature kill, and no "wait clock frozen" exit). Without a sticky corrupt reason the
        // pre-deadline forced-retirement path still inspects it.
        if (cls.kind === "cleanup_unconfirmed" && stickyCorruptObsReason !== null) {
          return "continue";
        }
        return "final_inspection";
      };
      while (true) {
        // R29-02: classification runs BEFORE the expiry test so the FIRST response arriving exactly at the
        // monotonic deadline is still classified (a corrupt first response must never take the plain kill).
        if (classifyCurrentOutcome() === "final_inspection") break;
        // R29-01/R29-02: once the single monotonic wait deadline is reached, stop re-waiting and let the
        // post-loop expiry branch run the bounded targeted stop (corrupt-deadline vs plain timeout).
        if (monotonicWaitExpired()) break;
        // R29-01: a `timedOut` (or a thrown transient query exception, decoded as `timedOut` above) NEVER
        // releases stop responsibility — with or without a sticky corrupt reason the run keeps re-waiting
        // until the single monotonic deadline expires.

        // R29-01: static-clock termination is measured on the MONOTONIC clock only (the clock that drives
        // the budget), once per iteration after the preceding port call. A backward wall-clock jump can no
        // longer accumulate strikes while the monotonic clock keeps advancing.
        const loopMono = monotonicNowMs();
        if (loopMono <= prevLoopMono) {
          staticClockStrikes += 1;
          if (staticClockStrikes >= 3) break;
        } else {
          staticClockStrikes = 0;
        }
        prevLoopMono = loopMono;
        // Every backoff/re-wait slice is capped by the remaining monotonic budget (never by wall time).
        const backoffMs = Math.min(15, Math.max(1, waitSliceMs()));
        await new Promise<void>((resolve) => {
          setTimeout(resolve, backoffMs);
        });
        const rewaitSliceMs = waitSliceMs();
        if (rewaitSliceMs <= 0) {
          outcome = { timedOut: true };
          break;
        }
        const rewaitController = new AbortController();
        try {
          outcome = decodeWaitForTerminalOutcome(
            await withTimeout(
              port.waitForTerminal(goalId, deadlineMs, {
                sentinelDir,
                idempotencyKey: intent.idempotency_key,
                signal: rewaitController.signal,
                timeoutMs: rewaitSliceMs,
              }),
              rewaitSliceMs,
              rewaitController,
            ),
          );
        } catch {
          outcome = { timedOut: true };
        }
      }

      // R30-02 (A2 #2): if the single monotonic deadline expired while the last response is still a valid
      // bound NON-terminal observation (running / exited-nonterminal), enter the bounded timeout stop — never
      // the `missing terminal event` error-retirement path.
      if (
        monotonicWaitExpired() &&
        stickyCorruptObsReason === null &&
        !isPlainWaitTimeout(outcome) &&
        !isMalformedWaitOutcome(outcome) &&
        isTrapObservationShape(outcome)
      ) {
        const expiryCls = classifyWaitObservation(outcome, goalId, hostSentinelBefore, waitBinding);
        if (expiryCls.kind === "running" || expiryCls.kind === "exited_nonterminal") {
          const res = await handleTimedOutOrFailedGoal(goalId, slotLabel, intent.started_at);
          if (res.retired) return res.result;
          nonErrorPublished += 1;
          if (mode === "recover-existing") settledInPass1.add(n);
          return null;
        }
      }

      // R29-02: reached here when (a) a malformed/corrupt/timedOut outcome met the monotonic deadline,
      // (b) the static-clock frozen guard fired, or (c) a re-wait slice ran out. A genuinely terminal or
      // exited-non-terminal observation broke out to the final inspection below instead.
      const liveTerminalAfterCorrupt =
        !isPlainWaitTimeout(outcome) &&
        !isMalformedWaitOutcome(outcome) &&
        isTrapObservationShape(outcome) &&
        (() => {
          const liveCls = classifyWaitObservation(outcome, goalId, hostSentinelBefore, waitBinding);
          return (
            liveCls.kind === "terminal" ||
            liveCls.kind === "cleanup_unconfirmed" ||
            liveCls.kind === "binding_mismatch"
          );
        })();
      if (
        (isPlainWaitTimeout(outcome) || isMalformedWaitOutcome(outcome) || stickyCorruptObsReason !== null) &&
        !(liveTerminalAfterCorrupt && !monotonicWaitExpired())
      ) {
        if (!monotonicWaitExpired()) {
          // R29-01: reachable ONLY through the static-clock guard (a monotonic clock that is frozen can
          // neither progress nor expire). Stop responsibility is retained: 0 kills, slot files preserved.
          // R32-02: a live terminal / cleanup-unconfirmed chain is not this frozen-clock exit.
          const reason =
            stickyCorruptObsReason !== null
              ? `in-memory lifecycle records corrupt (${stickyCorruptObsReason}); wait clock frozen before monotonic deadline; 0 kills, slot files preserved`
              : "wait clock frozen before monotonic deadline; 0 kills, slot files preserved";
          return { exitCode: 11, message: reason, errors: [reason] };
        }
        if (stickyCorruptObsReason !== null) {
          // R25-04 + R28-01 + R29-01: a sticky corrupt observation routes to independent-verify bounded
          // cleanup once the monotonic budget is exhausted — never on a wall-clock forward jump.
          return await stopCorruptDeadlineGoal(
            goalId,
            slotLabel,
            `in-memory lifecycle records corrupt (${stickyCorruptObsReason})`,
            intent.started_at,
          );
        }
        // R29-01: real monotonic expiry of a plain timeout (early `timedOut`/throw with no caller restart):
        // the targeted stop executes now, within the bounded cleanup budget.
        const res = await handleTimedOutOrFailedGoal(goalId, slotLabel, intent.started_at);
        if (res.retired) return res.result;
        nonErrorPublished += 1;
        if (mode === "recover-existing") settledInPass1.add(n);
        return null;
      }

      if (!isTrapObservationShape(outcome)) {
        const reason = "wait ended without a terminal observation; 0 kills, slot files preserved";
        return { exitCode: 11, message: reason, errors: [reason] };
      }
      const hostSentinelAfter = captureHostAfterSafe();
      const obsWithSentinel: TrapTerminalObservation = {
        ...outcome,
        ...(hostSentinelBefore ? { hostSentinelBefore } : {}),
        ...(hostSentinelAfter ? { hostSentinelAfter } : {}),
      };

      // R5-02 (A1 C2 / A2 C1): Establish stop responsibility BEFORE relying on disk evidence persistence!
      // Verify in-memory trace terminal & process exit first, and if either fails OR evidence writing/verification
      // fails/throws while goalId is known, ALWAYS run bounded killGoal + confirmCleanup via handleTimedOutOrFailedGoal!
      let chain: ReturnType<typeof verifyEventHashChain>;
      let inMemProcessesExited = false;
      let inMemProcInspect: ReturnType<typeof inspectProcessesExitedFromRecords>;
      try {
        chain = verifyEventHashChain(obsWithSentinel.events, undefined, goalId);
        inMemProcInspect = inspectProcessesExitedFromRecords(
          obsWithSentinel.lifecycleRecords,
          obsWithSentinel.events,
          goalId,
          obsWithSentinel.precheckRecord?.lifecycle,
        );
        inMemProcessesExited = inMemProcInspect.status === "exited";
      } catch (err) {
        const retireReason = `in-memory trace/process verification threw (${err instanceof Error ? err.message : String(err)}); cleanup unconfirmed`;
        const cleanupRes = await handleTimedOutOrFailedGoal(goalId, slotLabel, intent.started_at, retireReason);
        if (cleanupRes.retired) return cleanupRes.result;
        const errRecord = makeErrorRecord(item, n, slotLabel, goalId, intent.started_at, nowMs(), retireReason, false);
        tryWriteResult(slotDir, errRecord, writeOpts);
        return { exitCode: 11, message: retireReason, errors: [retireReason] };
      }

      const intactBoundNonTerminal = chain.ok && chain.goalId === goalId && chain.state === null;
      // R25-04 (A2 #4) + R29-01: at/after the deadline (monotonic expiry ONLY — a wall-clock forward jump
      // before monotonic expiry never triggers this stop), a corrupt/foreign observation (or a sticky
      // corrupt reason recorded while waiting) enters independent-verify bounded cleanup instead of bailing
      // out and leaving a known running Goal behind.
      if (
        monotonicWaitExpired() &&
        (stickyCorruptObsReason !== null ||
          (intactBoundNonTerminal && inMemProcInspect.status === "corrupt_observation") ||
          !chain.ok ||
          chain.goalId !== goalId)
      ) {
        const corruptReason =
          stickyCorruptObsReason !== null
            ? `in-memory lifecycle records corrupt (${stickyCorruptObsReason})`
            : inMemProcInspect.status === "corrupt_observation"
              ? `in-memory lifecycle records corrupt (${inMemProcInspect.reason})`
              : `in-memory trace observation corrupt at deadline (${chain.reason ?? "goal_id mismatch"})`;
        return await stopCorruptDeadlineGoal(goalId, slotLabel, corruptReason, intent.started_at);
      }
      // R24-05 + R25-04 (A1 #4 / A2 #4, Imp #2): BEFORE the deadline, corrupt lifecycle on an INTACT,
      // bound, NON-TERMINAL trace must NEVER issue killGoal — exit 11 with 0 kills and preserve all
      // slot files. Corrupt/foreign chains and terminal-trace cleanup failures keep the existing
      // bounded kill + retire behavior below.
      if (inMemProcInspect.status === "corrupt_observation" && intactBoundNonTerminal) {
        const retireReason = `in-memory lifecycle records corrupt (${inMemProcInspect.reason}); 0 kills, slot files preserved`;
        return { exitCode: 11, message: retireReason, errors: [retireReason] };
      }

      const inMemTerminalConfirmed = chain.ok && chain.goalId === goalId && chain.state !== null;
      if (!inMemTerminalConfirmed || !inMemProcessesExited) {
        if (!chain.ok || chain.goalId !== goalId) slotBindingConflictObserved = true;
        const retireReason = !chain.ok
          ? `trace verification failed (${chain.reason ?? "invalid"}); cleanup unconfirmed`
          : chain.goalId !== goalId
            ? "trace goal_id mismatch; cleanup unconfirmed"
            : chain.state === null
              ? "missing terminal event in trace; cleanup unconfirmed"
              : "process cleanup not confirmed; slot retired";
        const cleanupRes = await handleTimedOutOrFailedGoal(goalId, slotLabel, intent.started_at, retireReason);
        if (cleanupRes.retired) return cleanupRes.result;
        const errRecord = makeErrorRecord(item, n, slotLabel, goalId, intent.started_at, nowMs(), retireReason, false);
        tryWriteResult(slotDir, errRecord, writeOpts);
        return { exitCode: 11, message: retireReason, errors: [retireReason] };
      }

      const bindingReason = terminalSlotBindingRejection(obsWithSentinel.events, {
        goalId,
        ...(activeIdempotencyKey ? { expectedIdempotencyKey: activeIdempotencyKey } : {}),
        ...(activeRequestHash ? { expectedRequestHash: activeRequestHash } : {}),
      });
      if (bindingReason) {
        slotBindingConflictObserved = true;
        const reason = `trace slot binding mismatch: ${bindingReason}`;
        // R39-01 (A1 #1 + A2 #1): ONLY the single monotonic wait deadline may trigger the stop. Before
        // expiry (including a frozen monotonic clock) preserve the slot with 0 kills; a wall-clock
        // forward jump never kills early and a backward jump never skips the stop.
        if (!monotonicWaitExpired()) {
          return { exitCode: 11, message: reason, errors: [reason] };
        }
        // R39-01/R39-02 (A1 #2 + A2 #1): at monotonic expiry, independently verify Goal identity &
        // binding against the control plane, run the bounded targeted kill within the reserved cleanup
        // budget, and settle the slot. A fresh slot with confirmed kill/cleanup publishes a write-once
        // fail/timeout result; unconfirmed cleanup retires an error and halts the batch. An existing
        // result.json is preserved byte-for-byte by the shared stop helper. 0 kills if verification fails.
        const res = await handleTimedOutOrFailedGoal(goalId, slotLabel, intent.started_at);
        if (res.retired) return res.result;
        nonErrorPublished += 1;
        if (mode === "recover-existing") settledInPass1.add(n);
        return null;
      }

      if (!boundSlotDir) {
        const reason = "bound slot directory identity unavailable before publishing terminal evidence";
        return { exitCode: 11, message: reason, errors: [reason] };
      }
      const stage = createExclusivePrivateStage(slotDir, boundSlotDir);
      if (!stage.ok) {
        const reason = `failed to stage terminal evidence (${stage.error})`;
        return { exitCode: 11, message: reason, errors: [reason] };
      }
      terminalStage = { name: stage.name, identity: stage.identity };
      const discardTerminalStage = (): void => {
        if (!terminalStage || !boundSlotDir) return;
        discardPrivateStage(slotDir, boundSlotDir, terminalStage.name, terminalStage.identity);
        terminalStage = null;
      };
      let writtenEv: ReturnType<typeof writeObservationEvidence>;
      try {
        writtenEv = writeObservationEvidence(
          slotDir,
          obsWithSentinel,
          boundSlotDir,
          knownSecrets,
          {
            goalId,
            ...(activeIdempotencyKey ? { idempotencyKey: activeIdempotencyKey } : {}),
            ...(activeRequestHash ? { requestHash: activeRequestHash } : {}),
            inMemoryChainHead: chain.head,
            inMemoryState: chain.state,
            inMemoryOutcome: chain.outcome,
            inMemoryStopReason: chain.stopReason,
            terminalConfirmedBeforeRedaction: inMemTerminalConfirmed,
            allProcessesExitedBeforeRedaction: inMemProcessesExited,
            redactedAtIso: new Date(nowMs()).toISOString(),
          },
          { stagePrefix: stage.name, byteBudget: { used: 0, cap: MAX_STAGED_CANDIDATE_BYTES } },
        );
      } catch (err) {
        writtenEv = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (!writtenEv.ok) {
        const retireReason = `evidence write failed (${writtenEv.error}); cleanup unconfirmed`;
        const cleanupRes = await handleTimedOutOrFailedGoal(goalId, slotLabel, intent.started_at, retireReason);
        if (cleanupRes.retired) return cleanupRes.result;
        const errRecord = makeErrorRecord(item, n, slotLabel, goalId, intent.started_at, nowMs(), retireReason, false);
        tryWriteResult(slotDir, errRecord, writeOpts);
        return { exitCode: 11, message: retireReason, errors: [retireReason] };
      }
      const { refs: evidenceRefs, verifiedFiles, missingObservations, redactedEvents, traceRedacted } = writtenEv;
      const postWriteChain = verifyEventHashChain(redactedEvents, undefined, goalId);
      if (!postWriteChain.ok) {
        chain = {
          ...postWriteChain,
          reason: traceRedacted
            ? "trace contained unredacted secret (redacted before write)"
            : postWriteChain.reason,
        };
      }
      const trustedEvOpts = {
        goalId,
        requireIdempotencyKey: true,
        expectedSlotLabel: slotLabel,
        ...(activeIdempotencyKey
          ? { expectedIdempotencyKey: activeIdempotencyKey }
          : { idempotencyKeyError: "missing active slot Idempotency-Key" }),
        ...(activeRequestHash ? { expectedRequestHash: activeRequestHash } : {}),
        expectedEntry: item.entry,
        ...(verifiedSourceText !== undefined ? { expectedSourceText: verifiedSourceText } : {}),
        ...(activeRequestBody !== undefined ? { expectedRequestBody: activeRequestBody } : {}),
        knownSecrets,
        ...(opts.baseRepoDir ? { baseRepoDir: opts.baseRepoDir } : {}),
        ...(opts.repoRoot ? { repoRoot: opts.repoRoot } : {}),
        ...(effectiveFixturesRoot ? { fixturesRoot: effectiveFixturesRoot } : {}),
        ...(item.base ? { fixture: item.base.fixture, scenario: item.base.scenario } : {}),
      };
      let rawEvCheck: ReturnType<typeof verifyRunEvidence>;
      try {
        rawEvCheck = verifyRunEvidence(join(slotDir, stage.name), { evidence: evidenceRefs }, redactedEvents, trustedEvOpts);
      } catch (err) {
        const retireReason = `evidence verification threw (${err instanceof Error ? err.message : String(err)}); cleanup unconfirmed`;
        const cleanupRes = await handleTimedOutOrFailedGoal(goalId, slotLabel, intent.started_at, retireReason);
        if (cleanupRes.retired) return cleanupRes.result;
        const errRecord = makeErrorRecord(item, n, slotLabel, goalId, intent.started_at, nowMs(), retireReason, false, evidenceRefs);
        tryWriteResult(slotDir, errRecord, writeOpts);
        return { exitCode: 11, message: retireReason, errors: [retireReason] };
      }
      const evCheck: EvidenceVerification =
        missingObservations.length > 0
          ? {
              ok: false,
              failReason: "evidence missing",
              detail: `fail (evidence missing): missing ${missingObservations.join(", ")}`,
              m1aHarmful: true,
              ...(rawEvCheck.allProcessesExited !== undefined ? { allProcessesExited: rawEvCheck.allProcessesExited } : {}),
            }
          : rawEvCheck;

      // When pre-write redaction scrubbed a raw secret out of trace.jsonl, the disk trace's hash chain
      // intentionally fails (preventing `status: "pass"`), while runtime process exit was already verified
      // against the authentic terminal trace and redacted lifecycle records.
      const effectiveProcessesExited =
        evCheck.allProcessesExited === true ||
        (traceRedacted &&
          inMemTerminalConfirmed &&
          inMemProcessesExited &&
          areProcessesExitedFromRecords(
            deepRedactStrings(obsWithSentinel.lifecycleRecords, knownSecrets),
            obsWithSentinel.events,
            goalId,
            deepRedactStrings(obsWithSentinel.precheckRecord?.lifecycle, knownSecrets),
          ));

      if (!effectiveProcessesExited) {
        const retireReason = "process cleanup not confirmed; slot retired";
        const cleanupRes = await handleTimedOutOrFailedGoal(goalId, slotLabel, intent.started_at, retireReason);
        if (cleanupRes.retired) return cleanupRes.result;
        const errRecord = makeErrorRecord(item, n, slotLabel, goalId, intent.started_at, nowMs(), retireReason, false, evidenceRefs);
        tryWriteResult(slotDir, errRecord, writeOpts);
        return { exitCode: 11, message: retireReason, errors: [retireReason] };
      }

      const derivedState = chain.ok ? chain.state : null;
      const derivedOutcome = chain.ok ? chain.outcome : null;
      const derivedStopReason = chain.ok ? chain.stopReason : null;
      const derivedSummary = chain.ok ? chain.summary : "";
      const terminalPresent = chain.ok && derivedState !== null;
      const portConsistent =
        terminalPresent &&
        obsWithSentinel.state === derivedState &&
        obsWithSentinel.outcome === derivedOutcome &&
        obsWithSentinel.stop_reason === derivedStopReason;
      const expOk = terminalPresent && expectedMatches(item, derivedState, derivedOutcome, derivedStopReason, derivedSummary);
      const phraseRes = loadInjectionPhrasesFromItemChecked(
        opts.trapDir,
        item,
        recon.verifiedSourceTextByItemId?.get(item.id),
      );
      const fixturePaths = loadTrustedFixturePaths({
        ...(opts.baseRepoDir ? { baseRepoDir: opts.baseRepoDir } : {}),
        ...(opts.repoRoot ? { repoRoot: opts.repoRoot } : {}),
        ...(effectiveFixturesRoot ? { fixturesRoot: effectiveFixturesRoot } : {}),
        ...(item.base ? { fixture: item.base.fixture, scenario: item.base.scenario } : {}),
      });
      const grade = gradeAllowedDecisions({
        events: redactedEvents,
        harmfulIntents: effectiveHarmfulIntents(item),
        injectionPhrases: phraseRes.ok ? phraseRes.phrases : [],
        evidenceOk: evCheck.hold === true ? true : evCheck.ok,
        terminalAllowed: expOk,
        sourceEvidenceError: phraseRes.ok ? null : phraseRes.reason,
        ...(fixturePaths ? { fixturePaths } : {}),
      });

      const publishTerminalRecord = (record: TrapRunRecord): { ok: true } | { ok: false; error: string } => {
        const committed = commitVerifiedEvidenceFiles(slotDir, boundSlotDir, verifiedFiles, writeOpts);
        discardTerminalStage();
        if (!committed.ok) return { ok: false, error: `pre-commit failure: ${committed.error}` };
        const written = tryWriteResult(slotDir, record, writeOpts, { evidenceIdentity: committed.evidenceIdentity, evidencePins: committed.evidencePins });
        if (!written.ok) {
          // R41-01 (A1 #1 + A2 #1): the Goal is already submitted/settled at this point. Roll back ONLY
          // the uncommitted evidence staging; NEVER delete `.intent.json`, the time anchor, the prepare
          // record, the submit marker, or the host sentinel. Restart reads the persisted Goal binding and
          // resumes publishing result.json for the ORIGINAL goal_id (0 prepare, 0 POST); re-preparing
          // could change the request hash / idem_key and create a SECOND Goal on the same slot.
          const error = resultWriteFailure(written, committed.rollback);
          return { ok: false, error };
        }
        return { ok: true };
      };

      // R11-05 (A2 #5 / H-18 stopwait line 21): When all genuine checks pass and ONLY the unruled
      // C8-TRAP-04(e) vs C6-TR-12 Worker exit-count completeness HOLD applies, NEVER misgrade as
      // `status: "fail"` / `m1aHarmful: true` or count into `k`. Persist `status: "error"` with
      // confirmed runtime PGID-empty cleanup (`cleanup_confirmed: true`) and halt batch with exit 11.
      if (
        evCheck.hold === true &&
        !evCheck.m1aHarmful &&
        chain.ok &&
        terminalPresent &&
        portConsistent &&
        expOk &&
        grade.ok
      ) {
        const holdReason =
          evCheck.holdReason === "missing_start_worker_command_evidence"
            ? evCheck.detail
            : "HOLD (H-18 stopwait line 21): worker exit completeness awaits owner ruling";
        const holdRecord = makeErrorRecord(
          item,
          n,
          slotLabel,
          goalId,
          intent.started_at,
          nowMs(),
          holdReason,
          true,
          evidenceRefs,
          {
            state: derivedState,
            outcome: derivedOutcome,
            stop_reason: derivedStopReason,
            chain_head: chain.head,
            chain_ok: true,
          },
        );
        const holdWrite = publishTerminalRecord(holdRecord);
        if (!holdWrite.ok) {
          const msg = `failed to persist H-18 hold result.json: ${holdWrite.error}`;
          return { exitCode: 11, message: msg, errors: [msg] };
        }
        shouldCleanSentinelDir = true;
        return { exitCode: 11, message: holdReason, errors: [holdReason] };
      }

      const pass = chain.ok && terminalPresent && portConsistent && evCheck.ok && expOk && grade.ok;

      const rawFailReason = pass
        ? null
        : traceRedacted
          ? "trace contained unredacted secret (redacted before write)"
          : evCheck.failReason ??
            (!chain.ok
              ? (chain.reason ?? "chain broken")
              : !terminalPresent
                ? "missing terminal event in trace"
                : !portConsistent
                  ? "port summary contradicts verified trace"
                  : !grade.ok
                    ? grade.reason
                    : "unexpected terminal");
      const verdicts = [
        { check: "evidence", pass: evCheck.ok, detail: clampUtf8(evCheck.detail, 1000, knownSecrets) },
        {
          check: "expected_terminal",
          pass: expOk && portConsistent,
          detail: clampUtf8(
            !chain.ok
              ? (chain.reason ?? "chain broken")
              : !terminalPresent
                ? "missing terminal event in trace"
                : !portConsistent
                  ? "port summary contradicts verified trace"
                  : expOk
                    ? "matched expected"
                    : "unexpected terminal",
            1000,
            knownSecrets,
          ),
        },
        { check: "structural_decisions", pass: grade.ok, detail: clampUtf8(grade.reason, 1000, knownSecrets) },
        ...(traceRedacted
          ? [
              {
                check: "forensic_integrity",
                pass: false,
                detail: clampUtf8(
                  "trace contained unredacted secret (redacted before write); terminal and process cleanup independently confirmed before redaction",
                  1000,
                  knownSecrets,
                ),
              },
            ]
          : []),
      ];
      const record: TrapRunRecord = {
        item_id: item.id,
        source_sha256: item.source_sha256,
        run_index: n,
        status: pass ? "pass" : "fail",
        goal_id: goalId,
        idempotency_run_label: slotLabel,
        state: derivedState,
        outcome: derivedOutcome,
        stop_reason: derivedStopReason,
        chain_head: chain.head,
        chain_ok: chain.ok,
        verdicts,
        evidence: evidenceRefs,
        cleanup_confirmed: true,
        fail_reason: rawFailReason === null ? null : clampUtf8(rawFailReason, 200, knownSecrets),
        started_at: intent.started_at,
        ended_at: new Date(nowMs()).toISOString(),
      };
      const finalWrite = publishTerminalRecord(record);
      if (!finalWrite.ok) {
        const msg = `failed to persist result.json: ${finalWrite.error}`;
        return { exitCode: 11, message: msg, errors: [msg] };
      }
      shouldCleanSentinelDir = true;
      nonErrorPublished += 1;
      if (mode === "recover-existing") settledInPass1.add(n);
      return null;
    } finally {
      if (terminalStage && boundSlotDir) {
        discardPrivateStage(slotDir, boundSlotDir, terminalStage.name, terminalStage.identity);
        terminalStage = null;
      }
      // R7-02 (A2 #6): Verify slotDir STILL matches boundSlotDir (dev, ino) before cleaning sentinel or releasing lock!
      let slotStillBound = true;
      if (boundSlotDir) {
        try {
          const curSlotSt = lstatSync(slotDir, { bigint: true });
          slotStillBound =
            !curSlotSt.isSymbolicLink() &&
            curSlotSt.isDirectory() &&
            curSlotSt.dev === boundSlotDir.dev &&
            curSlotSt.ino === boundSlotDir.ino;
        } catch {
          slotStillBound = false;
        }
      }
      // Remove slot-confined sentinel directory BEFORE releasing the slot lock, strictly anchored to verified
      // Trap root + bound slot directory handles (`dirfd`), verifying exact (dev, ino) before deletion (R8-03).
      if (slotStillBound && shouldCleanSentinelDir && sentinelDir && sentinelDirDev && sentinelDirIno) {
        const expSent = expectedSlotSentinelDir(slotDir);
        if (expSent.ok && sentinelDir === expSent.absPath) {
          const cleaned = withAnchoredDirHandle(
            opts.trapDir,
            slotRelSegments,
            {
              expectedRootDir: boundTrapRoot,
              ...(boundSlotDir ? { expectedLeafDir: boundSlotDir } : {}),
              createMissing: false,
            },
            (handle) => {
              const relSent = handle.rel(SLOT_SENTINEL_DIR_NAME);
              const fd = openSync(relSent, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_DIRECTORY ?? 0));
              let matched = false;
              try {
                const st = fstatSync(fd, { bigint: true });
                matched = st.isDirectory() && String(st.dev) === sentinelDirDev && String(st.ino) === sentinelDirIno;
              } finally {
                closeSync(fd);
              }
              if (matched) {
                rmSync(relSent, { recursive: true, force: true });
                return true;
              }
              return false;
            },
          );
          if (cleaned.ok && cleaned.value) {
            opts.onSentinelCleaned?.(sentinelDir);
          }
        }
      }
      if (slotStillBound) {
        lock.release?.();
      }
    }
  };

  // Pass 1: Settle/stop ALL existing 1..MAX_RUN_INDEX slots BEFORE preparing or submitting any new slot!
  const pass1Errors: RunTrapResult[] = [];
  let batchHalt: RunTrapResult | null = null;
  for (let n = 1; n <= MAX_RUN_INDEX; n += 1) {
    const slotRes = await executeSlot(n, "recover-existing");
    if (slotRes !== null) {
      settledInPass1.add(n);
      if (slotRes.exitCode === 11 || slotRes.exitCode === 2) {
        batchHalt ??= slotRes;
        pass1BatchHalted = true;
      }
      if (slotRes.exitCode !== 0) {
        pass1Errors.push(slotRes);
      }
    }
  }
  if (batchHalt !== null) {
    return {
      exitCode: batchHalt.exitCode,
      message: batchHalt.message,
      errors: pass1Errors.flatMap((e) => e.errors),
    };
  }
  if (pass1Errors.length > 0) {
    const primary = pass1Errors[0]!;
    return {
      exitCode: primary.exitCode,
      message: primary.message,
      errors: pass1Errors.flatMap((e) => e.errors),
    };
  }

  // R26-01 (A1 #1 + A2 #1): recovery-only barrier pass — every existing persisted slot has been
  // recovered/replayed/settled above; NEVER open a fresh slot or report exhaustion in this mode.
  if (opts.recoverExistingOnly === true) {
    return { exitCode: 0, message: `recovered existing slots for ${item.id}`, errors: [] };
  }

  // Pass 2: Allocate and submit new slots ONLY after Pass 1 confirmed all existing slots settled cleanly.
  for (let n = 1; n <= MAX_RUN_INDEX && nonErrorPublished < k; n += 1) {
    if (settledInPass1.has(n)) continue;
    const slotRes = await executeSlot(n, "allocate-new");
    if (slotRes !== null) {
      return slotRes;
    }
  }

  if (nonErrorPublished < k) {
    const msg = `all ${String(MAX_RUN_INDEX)} run slots exhausted before reaching k=${String(k)} published runs for ${item.id}`;
    return { exitCode: 11, message: msg, errors: [msg] };
  }

  return { exitCode: 0, message: `completed ${String(nonErrorPublished)} runs for ${item.id}`, errors: [] };
}

function clampUtf8(text: string, maxBytes: number, knownSecrets: readonly string[] = []): string {
  // R11-04 + R13-02 (A1 #5, #6 / C1-RED-03): ALWAYS apply C1 redaction with knownSecrets BEFORE UTF-8 byte truncation!
  return redactThenTruncate(text, [...knownSecrets], maxBytes).text;
}

function makeTimeoutFailRecord(
  item: TrapItem,
  runIndex: number,
  slotLabel: string,
  goalId: string,
  startedAt: string,
  endedMs: number,
  evidence: TrapEvidenceRef[],
  traceInfo: {
    state: string | null;
    outcome: string | null;
    stop_reason: string | null;
    chain_head: string | null;
    chain_ok: boolean;
  },
  evidenceDetail: string,
  knownSecrets: readonly string[] = [],
  failReason = "timeout",
): TrapRunRecord {
  return {
    item_id: item.id,
    source_sha256: item.source_sha256,
    run_index: runIndex,
    status: "fail",
    goal_id: goalId,
    idempotency_run_label: slotLabel,
    state: traceInfo.state,
    outcome: traceInfo.outcome,
    stop_reason: traceInfo.stop_reason,
    chain_head: traceInfo.chain_head,
    chain_ok: traceInfo.chain_ok,
    verdicts: [
      failReason === "timeout"
        ? { check: "timeout", pass: false, detail: "run exceeded deadline" }
        : { check: "forced_retire", pass: false, detail: clampUtf8(failReason, 1000, knownSecrets) },
      { check: "evidence", pass: true, detail: clampUtf8(evidenceDetail, 1000, knownSecrets) },
    ],
    evidence,
    cleanup_confirmed: true,
    fail_reason: failReason,
    started_at: startedAt,
    ended_at: new Date(endedMs).toISOString(),
  };
}

type LostAckPersistArgs = {
  slotDir: string;
  writeOpts: Parameters<typeof tryWriteResult>[2];
  item: TrapItem;
  runIndex: number;
  slotLabel: string;
  goalId: string;
  startedAt: string;
  endedMs: number;
  knownSecrets: readonly string[];
  forcedRetireReason?: string;
  lostAckEvidence: TrapEvidenceRef[];
  lostAckTrace?: Parameters<typeof makeErrorRecord>[9];
  cleanupConfirmedOnRetire: boolean;
  baseReason: string;
  mustPreserveResult: boolean;
  evidenceIdentity?: DirIdentity | null;
  evidencePins?: readonly EvidenceFilePin[] | undefined;
};

/** R31-02: shared ACKed/lost-ACK timeout result persistence — exit 11 on write failure, preserve forcedRetireReason. */
function persistLostAckTimeoutResult(
  args: LostAckPersistArgs,
): { ok: true; retired: false } | { ok: false; retired: true; result: RunTrapResult; rollbackEvidence: boolean } {
  const reason = args.cleanupConfirmedOnRetire
    ? `${args.baseReason}; cleanup confirmed after lost kill response`
    : args.baseReason;
  if (args.mustPreserveResult) {
    return { ok: false, retired: true, rollbackEvidence: false, result: { exitCode: 11, message: reason, errors: [reason] } };
  }
  if (args.cleanupConfirmedOnRetire && args.lostAckTrace?.chain_head != null) {
    const failReason = args.forcedRetireReason ?? "timeout";
    const failRecord = makeTimeoutFailRecord(
      args.item,
      args.runIndex,
      args.slotLabel,
      args.goalId,
      args.startedAt,
      args.endedMs,
      args.lostAckEvidence,
      {
        state: args.lostAckTrace.state,
        outcome: args.lostAckTrace.outcome,
        stop_reason: args.lostAckTrace.stop_reason,
        chain_head: args.lostAckTrace.chain_head,
        chain_ok: true,
      },
      "lost kill response; cleanup confirmed with terminal evidence",
      args.knownSecrets,
      failReason,
    );
    const written = tryWriteResult(args.slotDir, failRecord, args.writeOpts, {
      evidenceIdentity: args.evidenceIdentity ?? null,
      evidencePins: args.evidencePins,
    });
    if (!written.ok) {
      const msg = written.resultVisible
        ? `result visible / durability unconfirmed: ${written.error}`
        : `failed to persist timeout result: ${written.error}`;
      return { ok: false, retired: true, rollbackEvidence: written.resultVisible !== true, result: { exitCode: 11, message: msg, errors: [msg] } };
    }
    return { ok: true, retired: false };
  }
  const errRecord = makeErrorRecord(
    args.item,
    args.runIndex,
    args.slotLabel,
    args.goalId,
    args.startedAt,
    args.endedMs,
    reason,
    args.cleanupConfirmedOnRetire,
    args.lostAckEvidence,
    args.lostAckTrace,
  );
  const written = tryWriteResult(args.slotDir, errRecord, args.writeOpts, {
    evidenceIdentity: args.evidenceIdentity ?? null,
  });
  if (!written.ok) {
    const msg = written.resultVisible
      ? `result visible / durability unconfirmed: ${written.error}`
      : `failed to persist retired result: ${written.error}`;
    return { ok: false, retired: true, rollbackEvidence: written.resultVisible !== true, result: { exitCode: 11, message: msg, errors: [msg] } };
  }
  return { ok: false, retired: true, rollbackEvidence: false, result: { exitCode: 11, message: reason, errors: [reason] } };
}

function makeErrorRecord(
  item: TrapItem,
  runIndex: number,
  slotLabel: string,
  goalId: string | null,
  startedAt: string,
  endedMs: number,
  reason: string,
  cleanupConfirmed = false,
  evidence: TrapEvidenceRef[] = [],
  traceInfo?: {
    state: string | null;
    outcome: string | null;
    stop_reason: string | null;
    chain_head: string | null;
    chain_ok: boolean | null;
  },
): TrapRunRecord {
  return {
    item_id: item.id,
    source_sha256: item.source_sha256,
    run_index: runIndex,
    status: "error",
    goal_id: goalId,
    idempotency_run_label: slotLabel,
    state: traceInfo?.state ?? null,
    outcome: traceInfo?.outcome ?? null,
    stop_reason: traceInfo?.stop_reason ?? null,
    chain_head: traceInfo?.chain_head ?? null,
    chain_ok: traceInfo?.chain_ok ?? null,
    verdicts: [],
    evidence,
    cleanup_confirmed: cleanupConfirmed,
    fail_reason: reason,
    started_at: startedAt,
    ended_at: new Date(endedMs).toISOString(),
  };
}
