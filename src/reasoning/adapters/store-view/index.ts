// Store-backed GoalView and TurnIndexReader adapters built on C2 EventStore & ArtifactStore ports (D7).
// Bound to one tenant_id at creation; honors 5s timeout + caller AbortSignal; sanitizes all
// underlying store failures into StoreUnavailable without paths or raw error messages (C5-GV-01).

import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import { redactJsonValueAsync } from "../../domain/sanitization.js";
import { scanEventLinesWithinBudget } from "../../application/ownership.js";
import type {
  GoalState,
  PlanStep,
  TaskRole,
  TaskState,
  UntrustedSource,
} from "../../ports/contracts.js";
import {
  ArtifactCorruptError,
  ReasoningAbortError,
  StoreUnavailableError,
  type ArtifactStorePort,
  type EventEnvelope,
  type EventStorePort,
  type EventStoreRow,
  type GoalSnapshot,
  type GoalView,
  type PointerContent,
  type ReviewCheckResult,
  type SecretProvider,
  type TaskResult,
  type TaskSummary,
  type TurnIndexReader,
} from "../../ports/ports.js";

const STORE_QUERY_TIMEOUT_MS = 5000;
const ARTIFACT_PTR_RE = /^artifact:([0-9a-f]{64})$/;
const EVENT_PTR_RE = /^event:(e_[0-9A-HJKMNP-TV-Z]{26})$/;

export interface StoreGoalViewDeps {
  events: EventStorePort;
  artifacts: ArtifactStorePort;
  tenant_id: string;
  query_timeout_ms?: number;
  secrets?: SecretProvider;
}

export interface StoreTurnIndexDeps {
  events: EventStorePort;
  tenant_id: string;
  query_timeout_ms?: number;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : [];
}

function extractSha(pointer: unknown): string | null {
  if (typeof pointer !== "string") return null;
  const base = pointer.split("#")[0] ?? "";
  const m = ARTIFACT_PTR_RE.exec(base);
  return m ? m[1]! : null;
}

async function runScopedQuery<T>(
  signal: AbortSignal,
  timeoutMs: number,
  fn: (querySignal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (signal.aborted) {
    throw new ReasoningAbortError();
  }
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = (): void => {
    controller.abort(signal.reason);
  };
  // R54-01 (A1 #1 + A2 #1): propagation-resistant forwarding so an earlier external
  // stopImmediatePropagation listener on the caller signal can never hide a kill from
  // the scoped query (and the wait below can never outlive the aborted caller).
  const parentSubscription = addAbortListener(signal, onParentAbort);
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort("store_timeout");
  }, Math.max(1, timeoutMs));

  try {
    return await new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        if (signal.aborted) reject(new ReasoningAbortError());
        else reject(new StoreUnavailableError());
      };
      const subscription = addAbortListener(controller.signal, onAbort);
      fn(controller.signal).then(
        (res) => {
          subscription[Symbol.dispose]();
          if (signal.aborted) reject(new ReasoningAbortError());
          else resolve(res);
        },
        (err: unknown) => {
          subscription[Symbol.dispose]();
          if (signal.aborted) {
            reject(new ReasoningAbortError());
            return;
          }
          if (timedOut) {
            reject(new StoreUnavailableError());
            return;
          }
          if (
            err instanceof ArtifactCorruptError ||
            (err instanceof Error && err.name === "ArtifactCorrupt")
          ) {
            reject(new ArtifactCorruptError());
            return;
          }
          // Strip underlying paths and database error messages (C5-GV-01b).
          reject(new StoreUnavailableError());
        },
      );
    });
  } finally {
    clearTimeout(timer);
    parentSubscription[Symbol.dispose]();
  }
}

/**
 * R56-02 (A1 #1 + A2 #2): the canonical C1 `id` is the primary event identity. EVERY identity field
 * present on the row (canonical `id`, legacy `event_id`) must be a non-empty string and agree with
 * the others. A conflicting, empty, or non-string identity returns null so the row is quarantined
 * (fail closed) — it can never be projected under, or bind a pointer to, the wrong event.
 */
function normalizedEventId(ev: EventStoreRow): string | null {
  const rec = asRecord(ev);
  const present: unknown[] = [];
  if ("id" in rec) present.push(rec["id"]);
  if ("event_id" in rec) present.push(rec["event_id"]);
  if (present.length === 0) return null;
  let canonical: string | null = null;
  for (const field of present) {
    if (typeof field !== "string" || field.length === 0) return null;
    if (canonical === null) canonical = field;
    else if (field !== canonical) return null;
  }
  return canonical;
}

/** Normalize a canonical C1 or legacy-compatible row once at the boundary; null quarantines it. */
function normalizeEvent(ev: EventStoreRow): EventEnvelope | null {
  const id = normalizedEventId(ev);
  if (id === null) return null;
  return { ...ev, event_id: id, id };
}

function isOwnedEvent(ev: EventStoreRow, tenant_id: string, goal_id: string): boolean {
  // Fail-closed on missing or empty tenant_id (A1 Imp #2): never silently backfill tenant ownership.
  return (
    typeof ev.tenant_id === "string" &&
    ev.tenant_id.length > 0 &&
    ev.tenant_id === tenant_id &&
    ev.goal_id === goal_id
  );
}

function filterOwnedEvents(
  rawEvents: readonly EventStoreRow[],
  tenant_id: string,
  goal_id: string,
): EventEnvelope[] {
  const owned: EventEnvelope[] = [];
  for (const ev of rawEvents) {
    if (!isOwnedEvent(ev, tenant_id, goal_id)) continue;
    // R56-02: a row whose canonical id and legacy event_id conflict is quarantined, never projected.
    const normalized = normalizeEvent(ev);
    if (normalized !== null) owned.push(normalized);
  }
  return owned.sort((a, b) => a.goal_seq - b.goal_seq);
}

async function fetchGoalEventsFromPort(
  eventsPort: EventStorePort,
  boundTenantId: string | undefined,
  tenant_id: string,
  goal_id: string,
  signal: AbortSignal,
): Promise<EventStoreRow[]> {
  // R7-05 (A2-C5): Check signal.aborted BEFORE and immediately AFTER every await so a late
  // resolution from a cancel-ignoring EventStorePort never consumes data or starts another page.
  if (signal.aborted) {
    throw new ReasoningAbortError();
  }
  if (typeof tenant_id !== "string" || tenant_id.length === 0) {
    throw new StoreUnavailableError();
  }
  // R53-05 (A2 #3): refuse an explicit foreign bound_tenant_id BEFORE every query branch
  // (listByGoal, readSnapshot, readEvents) — the port must never be called across the
  // composition tenant boundary. A minimal `{ readSnapshot, readEvents }` store without a
  // binding stays authorized by the composition tenant (R52-04); post-read filterOwnedEvents
  // still drops foreign rows.
  const boundPresent = typeof boundTenantId === "string" && boundTenantId.length > 0;
  if (boundPresent && boundTenantId !== tenant_id) {
    throw new StoreUnavailableError();
  }
  if (typeof eventsPort.listByGoal === "function") {
    const out = await eventsPort.listByGoal(tenant_id, goal_id, { signal });
    if (signal.aborted) throw new ReasoningAbortError();
    return out;
  }
  if (typeof eventsPort.readSnapshot === "function") {
    const snap = await eventsPort.readSnapshot(goal_id, { tenant_id, signal });
    if (signal.aborted) throw new ReasoningAbortError();
    return Array.isArray(snap?.events) ? snap.events : [];
  }
  if (typeof eventsPort.readEvents === "function") {
    const all: EventStoreRow[] = [];
    let afterSeq = 0;
    for (let page = 0; page < 100; page += 1) {
      if (signal.aborted) throw new ReasoningAbortError();
      const batch = await eventsPort.readEvents(goal_id, afterSeq, 500, { tenant_id, signal });
      if (signal.aborted) throw new ReasoningAbortError();
      const items = Array.isArray(batch) ? batch : Array.isArray(batch?.events) ? batch.events : [];
      if (items.length === 0) break;
      all.push(...items);
      const lastSeq = items[items.length - 1]?.goal_seq ?? afterSeq;
      if (lastSeq <= afterSeq || items.length < 500) break;
      afterSeq = lastSeq;
    }
    return all;
  }
  throw new StoreUnavailableError();
}

/**
 * Extracts eligible artifact SHAs from structural fields only, enforcing priority:
 * goal.received.evidence -> "ci_log" > worker.output.artifact -> "worker_output"
 * > task.evidence.{diff_artifact,argv_artifact} & agent.tool.*.artifact -> "task_result".
 */
function buildEligibleArtifactSources(events: readonly EventEnvelope[]): Map<string, UntrustedSource> {
  const rank: Record<UntrustedSource, number> = {
    ci_log: 3,
    worker_output: 2,
    task_result: 1,
    objective: 0,
    review_detail: 0,
    policy_feedback: 0,
    related_goal_summary: 0,
    plan: 0,
    event: 0,
  };
  const map = new Map<string, UntrustedSource>();
  const register = (sha: string | null, source: UntrustedSource): void => {
    if (!sha) return;
    const prev = map.get(sha);
    if (!prev || rank[source] > rank[prev]) {
      map.set(sha, source);
    }
  };

  for (const ev of events) {
    const p = asRecord(ev.payload);
    if (ev.type === "goal.received") {
      for (const ptr of asStringArray(p["evidence"])) {
        register(extractSha(ptr), "ci_log");
      }
    } else if (ev.type === "worker.output") {
      register(extractSha(p["artifact"]), "worker_output");
    } else if (ev.type === "task.evidence") {
      register(extractSha(p["diff_artifact"]), "task_result");
      register(extractSha(p["argv_artifact"]), "task_result");
    } else if (ev.type === "agent.tool.called" || ev.type === "agent.tool.returned") {
      register(extractSha(p["artifact"]), "task_result");
    }
  }
  return map;
}

function projectGoalSnapshot(
  tenant_id: string,
  goal_id: string,
  events: readonly EventEnvelope[],
): GoalSnapshot {
  const received = events.find((e) => e.type === "goal.received");
  if (!received) {
    throw new StoreUnavailableError();
  }
  const rp = asRecord(received.payload);
  const target = asRecord(rp["target"]);
  const budget = asRecord(rp["budget"] ?? rp["limits_snapshot"]);

  let state: GoalState = "classify";
  let plan: PlanStep[] | undefined;
  let tokens = 0;
  let agentTurns = 0;
  let workerRuns = 0;
  const pendingPlanDecisions = new Map<string, PlanStep[]>();
  const turnLedger = new Map<
    string,
    { billed: number; state: "open" | "settled" | "timer_closed" | "superseded" }
  >();
  const timerTurnIds = new Set<string>();
  const timerEventIds = new Set<string>();

  const settleTurnTokens = (turnId: string, actual: number, isTimerZero: boolean): void => {
    const safeActual = Math.max(0, actual);
    if (turnId.length === 0) {
      tokens += safeActual;
      return;
    }
    const rec = turnLedger.get(turnId);
    if (!rec) {
      turnLedger.set(turnId, {
        billed: safeActual,
        state: isTimerZero ? "timer_closed" : "settled",
      });
      tokens += safeActual;
      return;
    }
    if (rec.state === "open") {
      if (isTimerZero) {
        // Timer reconciliation keeps the original reservation (no refund).
        rec.state = "timer_closed";
      } else {
        tokens = Math.max(0, tokens + safeActual - rec.billed);
        rec.billed = safeActual;
        rec.state = "settled";
      }
      return;
    }
    // Late or duplicate settlement for a superseded / timer_closed / settled turn_id:
    // NEVER refund downward; only charge positive excess above original reserve (R24 / A2-C3).
    if (safeActual > rec.billed) {
      tokens += safeActual - rec.billed;
      rec.billed = safeActual;
    }
  };

  for (const ev of events) {
    const p = asRecord(ev.payload);
    if (ev.type === "agent.turn.started") {
      agentTurns += 1;
      const ph = p["phase"];
      if (typeof ph === "string") state = ph as GoalState;
      const turnId = asString(p["turn_id"]);
      const reserved = Math.max(0, asNumber(p["reserved_tokens"]));
      // R4-07 (A2-C3 / R24): Any previously open turn superseded by a new turn.started
      // retains its full reserved_tokens; late settlements for it can only charge positive excess.
      for (const [prevId, prevRec] of turnLedger.entries()) {
        if (prevId !== turnId && prevRec.state === "open") {
          prevRec.state = "superseded";
        }
      }
      if (turnId.length > 0 && !turnLedger.has(turnId)) {
        turnLedger.set(turnId, { billed: reserved, state: "open" });
        tokens += reserved;
      }
    } else if (ev.type === "timer.fired") {
      if (p["purpose"] === "turn_timeout") {
        timerEventIds.add(ev.event_id);
        const ref = asString(p["ref"]);
        if (ref.length > 0) {
          timerTurnIds.add(ref);
          const existing = turnLedger.get(ref);
          if (existing && existing.state === "open") {
            existing.state = "timer_closed";
          }
        }
      }
    } else if (ev.type === "worker.started") {
      workerRuns += 1;
      state = "working";
    } else if (ev.type === "agent.decision") {
      const turnId = asString(p["turn_id"]);
      const usage = asRecord(p["usage"]);
      const actual = asNumber(usage["input_tokens"]) + asNumber(usage["output_tokens"]);
      settleTurnTokens(turnId, actual, false);
      const decision = asRecord(p["decision"]);
      if (decision["tool"] === "submit_plan") {
        const args = asRecord(decision["args"]);
        if (Array.isArray(args["steps"])) {
          pendingPlanDecisions.set(ev.event_id, args["steps"] as PlanStep[]);
        }
      }
    } else if (ev.type === "policy.allowed") {
      if (p["tool"] === "submit_plan") {
        const decId = asString(p["decision_event_id"]);
        const approved = pendingPlanDecisions.get(decId);
        if (approved !== undefined) {
          plan = approved;
        }
      }
    } else if (ev.type === "agent.turn.failed") {
      const turnId = asString(p["turn_id"]);
      const usage = asRecord(p["usage"]);
      const actual = asNumber(usage["input_tokens"]) + asNumber(usage["output_tokens"]);
      // R5-02 (A1-#2 / R24): Only persisted timer.fired reconciliation retains reserved_tokens at usage=0;
      // in-process zero-usage failures/timeouts settle to actual (0).
      const isTimerReconciled =
        (ev.causation_id != null && timerEventIds.has(ev.causation_id)) ||
        timerTurnIds.has(turnId);
      settleTurnTokens(turnId, actual, isTimerReconciled && actual === 0);
    } else if (ev.type === "goal.finished") {
      state = "finished";
    } else if (ev.type === "goal.stopped") {
      state = "stopped";
    }
  }

  const startMs = Date.parse(received.ts);
  const lastMs = Date.parse(events[events.length - 1]?.ts ?? received.ts);
  const wallClockS =
    Number.isFinite(startMs) && Number.isFinite(lastMs) && lastMs >= startMs
      ? Math.floor((lastMs - startMs) / 1000)
      : 0;

  const snapshot: GoalSnapshot = {
    goal_id,
    tenant_id,
    fixture: asString(target["fixture"]),
    scenario: typeof target["scenario"] === "string" ? target["scenario"] : null,
    origin: target["origin"] === "fixture" ? "fixture" : "external",
    state,
    objective: asString(rp["objective"]),
    allowed_scope: asStringArray(target["allowed_scope"]),
    evidence: asStringArray(rp["evidence"]),
    budget: {
      max_tokens: asNumber(budget["max_tokens"], 1),
      max_agent_turns: asNumber(budget["max_agent_turns"], 1),
      max_worker_runs: asNumber(budget["max_worker_runs"], 1),
      max_wall_clock_s: asNumber(budget["max_wall_clock_s"], 1),
    },
    spent: {
      tokens,
      agent_turns: agentTurns,
      worker_runs: workerRuns,
      wall_clock_s: wallClockS,
    },
  };
  if (plan !== undefined) snapshot.plan = plan;
  return snapshot;
}

function projectTasks(events: readonly EventEnvelope[]): Map<string, TaskResult> {
  const map = new Map<string, TaskResult>();
  for (const ev of events) {
    const p = asRecord(ev.payload);
    const taskId = typeof p["task_id"] === "string" ? p["task_id"] : (ev.task_id ?? null);
    if (!taskId) continue;

    if (ev.type === "task.created") {
      map.set(taskId, {
        task_id: taskId,
        role: p["role"] === "reviewer" ? ("reviewer" as TaskRole) : ("worker" as TaskRole),
        step_id: typeof p["step_id"] === "string" ? p["step_id"] : null,
        state: "pending" as TaskState,
        failure: null,
        worker_output_artifacts: [],
        tenant_id: ev.tenant_id,
        goal_id: ev.goal_id,
      });
      continue;
    }

    const existing = map.get(taskId);
    if (!existing) continue;

    if (ev.type === "worker.started" || ev.type === "review.started") {
      existing.state = "running";
    } else if (ev.type === "worker.output") {
      if (typeof p["artifact"] === "string") {
        existing.worker_output_artifacts = [
          ...(existing.worker_output_artifacts ?? []),
          p["artifact"],
        ];
      }
    } else if (ev.type === "worker.exited") {
      const reason = typeof p["reason"] === "string" ? p["reason"] : null;
      existing.exit_reason = reason;
      if (reason === "exited" && p["exit_code"] === 0) {
        existing.state = "succeeded";
      } else {
        existing.state = "failed";
        existing.failure = reason;
      }
      if (typeof p["summary"] === "string") existing.summary = p["summary"];
    } else if (ev.type === "task.evidence") {
      if (typeof p["diff_artifact"] === "string") existing.diff_artifact = p["diff_artifact"];
      if (typeof p["argv_artifact"] === "string") existing.argv_artifact = p["argv_artifact"];
      const rawFiles = p["files"];
      if (Array.isArray(rawFiles)) {
        const paths = rawFiles
          .map((entry) =>
            entry && typeof entry === "object" && !Array.isArray(entry)
              ? (entry as Record<string, unknown>)["path"]
              : null,
          )
          .filter((fp): fp is string => typeof fp === "string");
        if (paths.length > 0) existing.changed_files = paths;
      } else {
        const legacyFiles = asStringArray(p["changed_files"]);
        if (legacyFiles.length > 0) existing.changed_files = legacyFiles;
      }
    } else if (ev.type === "review.passed") {
      existing.state = "succeeded";
      if (Array.isArray(p["checks"])) {
        existing.review_checks = p["checks"] as ReviewCheckResult[];
      }
    } else if (ev.type === "review.rejected") {
      existing.state = "failed";
      existing.review_outcome = typeof p["outcome"] === "string" ? p["outcome"] : "checks_failed";
      existing.failure = existing.review_outcome;
      if (Array.isArray(p["checks"])) {
        existing.review_checks = p["checks"] as ReviewCheckResult[];
      }
    }
  }
  return map;
}

const ARTIFACT_DECODE_CHUNK_BYTES = 16_384;
// R54-04: same 2 MiB structural cap the consumers enforce, applied at the store entry.
const MAX_STORE_EVENT_BYTES = 2 * 1024 * 1024;
const EVENT_PRESCAN_YIELD_NODES = 4096;

function yieldDecodeTick(): Promise<void> {
  return new Promise<void>((resolve) => {
    if (typeof setImmediate === "function") setImmediate(resolve);
    else setTimeout(resolve, 0);
  });
}

// R55-05 (A1 Imp #1 + A2 Imp #1): structural node/depth caps so a heavily nested or huge
// low-string array/object fails closed BEFORE its children are expanded onto the stack.
const MAX_PRESCAN_NODES = 262_144;
const MAX_PRESCAN_DEPTH = 512;

function numberTokenLength(n: number): number {
  // Non-finite numbers serialize to `null`; finite ones to their exact decimal token.
  return Number.isFinite(n) ? String(n).length : 4;
}

/**
 * R54-04 (A1 Imp #2 + A2 Imp #1) + R55-05 (A1 Imp #1 + A2 Imp #1): cheap pre-materialization
 * bound for a stored event. Accumulates a LOWER BOUND on the compact serialized size: string
 * and key UTF-16 code units (<= their UTF-8 bytes) plus structural tokens (brackets/braces/
 * colons/commas) and primitive tokens (numbers/booleans/null). Array length and object key
 * count are accounted BEFORE their children are pushed, and total node/depth caps reject a
 * heavily nested or huge low-string body without expanding it. Because the bound never exceeds
 * the compact size (<= the pretty size actually emitted), crossing the cap proves the event is
 * oversize and fails closed BEFORE redaction copies or JSON.stringify allocate the full body.
 * Walks iteratively, polls the abort signal per node, and yields every 4096 nodes so a multi-MiB
 * payload never blocks a kill. The exact pretty-printed cap is still enforced after serialization.
 */
async function eventValueWithinBudget(
  value: unknown,
  signal: AbortSignal,
  maxBytes: number,
): Promise<boolean> {
  let units = 0;
  let structural = 0;
  let nodes = 0;
  const stack: Array<{ v: unknown; depth: number }> = [{ v: value, depth: 0 }];
  const overBudget = (): boolean => units + structural > maxBytes;
  // R56-04 (A1 Imp #1 + A2 Imp #1): JSON.stringify(..., null, 2) puts every child node on its own
  // line indented 2*depth spaces plus a trailing newline. 2*depth+1 is a LOWER BOUND on that
  // per-node overhead, so the estimate stays <= the indented size actually emitted: crossing the
  // cap proves the indented projection is oversize and fails closed BEFORE full materialization.
  const indentOf = (depth: number): number => 2 * depth + 1;
  while (stack.length > 0) {
    if (signal.aborted) throw new ReasoningAbortError();
    nodes += 1;
    if (nodes > MAX_PRESCAN_NODES) return false;
    if (nodes % EVENT_PRESCAN_YIELD_NODES === 0) {
      await yieldDecodeTick();
      if (signal.aborted) throw new ReasoningAbortError();
    }
    const { v: cur, depth } = stack.pop()!;
    if (depth > MAX_PRESCAN_DEPTH) return false;
    if (typeof cur === "string") {
      units += cur.length + 2; // surrounding quotes
      if (overBudget()) return false;
    } else if (typeof cur === "number") {
      structural += numberTokenLength(cur);
      if (overBudget()) return false;
    } else if (typeof cur === "boolean") {
      structural += cur ? 4 : 5;
      if (overBudget()) return false;
    } else if (cur === null) {
      structural += 4;
      if (overBudget()) return false;
    } else if (Array.isArray(cur)) {
      // Brackets + inter-element commas, and the child count, BEFORE pushing any child.
      structural += 2 + Math.max(0, cur.length - 1);
      if (overBudget()) return false;
      if (nodes + cur.length > MAX_PRESCAN_NODES) return false;
      if (depth + 1 > MAX_PRESCAN_DEPTH) return false;
      for (const item of cur) {
        structural += indentOf(depth + 1);
        if (overBudget()) return false;
        stack.push({ v: item, depth: depth + 1 });
      }
    } else if (cur !== null && typeof cur === "object") {
      const obj = cur as Record<string, unknown>;
      structural += 2; // braces
      if (overBudget()) return false;
      // R56-04: walk own enumerable keys incrementally (no Object.entries copy) so a huge wide
      // object is width/node/depth-bounded and abort-polled BEFORE its entries are materialized.
      let childIndex = 0;
      for (const key in obj) {
        if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
        if (signal.aborted) throw new ReasoningAbortError();
        childIndex += 1;
        if (nodes + stack.length + 1 > MAX_PRESCAN_NODES) return false;
        if (depth + 1 > MAX_PRESCAN_DEPTH) return false;
        units += key.length + 2; // surrounding quotes
        // One colon per key, an inter-member comma after the first, plus the indented-line overhead.
        structural += 1 + (childIndex > 1 ? 1 : 0) + indentOf(depth + 1);
        if (overBudget()) return false;
        if (childIndex % EVENT_PRESCAN_YIELD_NODES === 0) {
          await yieldDecodeTick();
          if (signal.aborted) throw new ReasoningAbortError();
        }
        stack.push({ v: obj[key], depth: depth + 1 });
      }
    }
  }
  return true;
}

/**
 * R12-02 (A2 Imp #3): Cooperatively yielding UTF-8 decoder & CRLF/CR-normalizing line splitter
 * that polls `signal.aborted` between ~16 KiB chunks so 10 MiB stored blobs never block cancellation
 * or stall the event loop before entering C5 redaction.
 */
async function decodeArtifactLinesChunkedAsync(
  raw: Uint8Array | string,
  signal: AbortSignal,
): Promise<string[]> {
  if (signal.aborted) {
    throw new ReasoningAbortError();
  }
  const lines: string[] = [];
  let carry = "";
  let pendingCr = false;

  const pushPiece = (piece: string): void => {
    let pos = 0;
    if (pendingCr) {
      pendingCr = false;
      if (piece.length > 0 && piece.charCodeAt(0) === 10) {
        pos = 1;
      }
    }
    if (pos >= piece.length) return;
    if (!piece.includes("\r", pos)) {
      let nl = piece.indexOf("\n", pos);
      if (nl === -1) {
        carry += pos === 0 ? piece : piece.slice(pos);
        return;
      }
      lines.push(carry.length > 0 ? carry + piece.slice(pos, nl) : piece.slice(pos, nl));
      carry = "";
      pos = nl + 1;
      while ((nl = piece.indexOf("\n", pos)) !== -1) {
        lines.push(piece.slice(pos, nl));
        pos = nl + 1;
      }
      if (pos < piece.length) {
        carry = piece.slice(pos);
      }
      return;
    }
    let segStart = pos;
    for (let i = pos; i < piece.length; i += 1) {
      const ch = piece.charCodeAt(i);
      if (ch === 10 || ch === 13) {
        const seg = piece.slice(segStart, i);
        lines.push(carry.length > 0 ? carry + seg : seg);
        carry = "";
        if (ch === 13) {
          if (i + 1 < piece.length) {
            if (piece.charCodeAt(i + 1) === 10) {
              i += 1;
            }
          } else {
            pendingCr = true;
          }
        }
        segStart = i + 1;
      }
    }
    if (segStart < piece.length) {
      carry += piece.slice(segStart);
    }
  };

  if (typeof raw === "string") {
    let offset = 0;
    while (offset < raw.length) {
      if (offset > 0) {
        await yieldDecodeTick();
      }
      if (signal.aborted) {
        throw new ReasoningAbortError();
      }
      let end = Math.min(raw.length, offset + ARTIFACT_DECODE_CHUNK_BYTES);
      if (end < raw.length) {
        const lastUnit = raw.charCodeAt(end - 1);
        if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
          end += 1;
        }
      }
      pushPiece(raw.slice(offset, end));
      offset = end;
    }
    lines.push(carry);
    return lines;
  }

  const decoder = new TextDecoder("utf-8");
  let offset = 0;
  while (offset < raw.byteLength) {
    if (offset > 0) {
      await yieldDecodeTick();
    }
    if (signal.aborted) {
      throw new ReasoningAbortError();
    }
    const end = Math.min(raw.byteLength, offset + ARTIFACT_DECODE_CHUNK_BYTES);
    const chunk = raw.subarray(offset, end);
    const decoded = decoder.decode(chunk, { stream: end < raw.byteLength });
    if (decoded.length > 0) {
      pushPiece(decoded);
    }
    offset = end;
  }
  const tail = decoder.decode();
  if (tail.length > 0) {
    pushPiece(tail);
  }
  lines.push(carry);
  return lines;
}

export function createStoreGoalView(deps: StoreGoalViewDeps): GoalView {
  // R8-04 (A2-C4) / R16-04 (A1 #4): Snapshot tenant_id, port references, fallback tenant binding,
  // and timeout immutably at creation time so post-creation mutation can never switch tenants or
  // retroactively bless an unbound EventStorePort.
  const tenantId = deps.tenant_id;
  const eventsPort = deps.events;
  const boundTenantId = eventsPort.bound_tenant_id;
  const artifactsPort = deps.artifacts;
  const secretsPort = deps.secrets;
  const timeoutMs = deps.query_timeout_ms ?? STORE_QUERY_TIMEOUT_MS;

  const loadEvents = async (goal_id: string, signal: AbortSignal): Promise<EventEnvelope[]> => {
    const raw = await runScopedQuery(signal, timeoutMs, (qSig) =>
      fetchGoalEventsFromPort(eventsPort, boundTenantId, tenantId, goal_id, qSig),
    );
    return filterOwnedEvents(raw, tenantId, goal_id);
  };

  return {
    async getGoal(goal_id, signal): Promise<GoalSnapshot> {
      const events = await loadEvents(goal_id, signal);
      return projectGoalSnapshot(tenantId, goal_id, events);
    },

    async listTasks(goal_id, signal): Promise<TaskSummary[]> {
      const events = await loadEvents(goal_id, signal);
      const tasks = projectTasks(events);
      return [...tasks.values()].map((t) => ({
        task_id: t.task_id,
        role: t.role,
        step_id: t.step_id,
        state: t.state,
        failure: t.failure,
        ...(typeof t.tenant_id === "string" ? { tenant_id: t.tenant_id } : {}),
        ...(typeof t.goal_id === "string" ? { goal_id: t.goal_id } : {}),
      }));
    },

    async getTaskResult(goal_id, task_id, signal): Promise<TaskResult | null> {
      const events = await loadEvents(goal_id, signal);
      const tasks = projectTasks(events);
      return tasks.get(task_id) ?? null;
    },

    async readPointer(goal_id, pointer, signal): Promise<PointerContent | null> {
      if (signal.aborted) throw new ReasoningAbortError();
      const base = pointer.split("#")[0] ?? "";
      const evMatch = EVENT_PTR_RE.exec(base);
      if (evMatch) {
        const eventId = evMatch[1]!;
        const events = await loadEvents(goal_id, signal);
        if (signal.aborted) throw new ReasoningAbortError();
        const found = events.find((e) => e.event_id === eventId);
        if (!found) return null;
        // R55-03 (A1 #3 + A2 #4) / R56-02: project the genuine C1 EventEnvelope (C1-CON-03) —
        // canonical `id` plus idem_key/payload_sha256 — stripping ONLY prev_hash and hash per
        // C5-TOOL-01a [event-ptr]. The canonical id is preserved verbatim (never overwritten by a
        // legacy event_id); the PointerContent side-channel keeps event_id for sideChannelMatches.
        const sanitized = {
          id: found.id ?? found.event_id,
          tenant_id: found.tenant_id,
          goal_id: found.goal_id,
          goal_seq: found.goal_seq,
          ts: found.ts,
          type: found.type,
          v: found.v,
          actor: found.actor,
          ...(found.task_id !== undefined ? { task_id: found.task_id } : {}),
          ...(found.causation_id !== undefined ? { causation_id: found.causation_id } : {}),
          ...(found.idem_key !== undefined ? { idem_key: found.idem_key } : {}),
          ...(found.payload_sha256 !== undefined ? { payload_sha256: found.payload_sha256 } : {}),
          payload: found.payload,
        };
        // R54-04 (A1 Imp #2 + A2 Imp #1): bound the stored event BEFORE the recursive
        // redaction and full JSON.stringify materialization so a multi-MiB body fails
        // closed without unbounded host CPU/memory work.
        if (!(await eventValueWithinBudget(sanitized, signal, MAX_STORE_EVENT_BYTES))) {
          throw new StoreUnavailableError("evidence event oversize");
        }
        if (signal.aborted) throw new ReasoningAbortError();
        // Recursively redact all strings/keys BEFORE JSON serialization so quote/backslash
        // secrets never escape (R3-04).
        const known = secretsPort
          ? await runScopedQuery(signal, timeoutMs, (qSig) => {
              if (qSig.aborted) throw new ReasoningAbortError();
              return Promise.resolve(secretsPort.allValues());
            })
          : [];
        if (signal.aborted) throw new ReasoningAbortError();
        const redactedEvent = await redactJsonValueAsync(sanitized, known, { signal });
        if (signal.aborted) throw new ReasoningAbortError();
        const lines = JSON.stringify(redactedEvent, null, 2).split("\n");
        // Exact UTF-8 cap on the serialized body (escapes/structure can inflate a body whose
        // raw code-unit sum passed the cheap pre-scan).
        const scan = scanEventLinesWithinBudget(lines, signal, MAX_STORE_EVENT_BYTES);
        if (scan.oversize) {
          throw new StoreUnavailableError("evidence event oversize");
        }
        return {
          source: "event",
          lines,
          tenant_id: found.tenant_id,
          goal_id: found.goal_id,
          event_id: found.event_id,
        };
      }

      const artMatch = ARTIFACT_PTR_RE.exec(base);
      if (!artMatch) return null;
      const sha = artMatch[1]!;

      const events = await loadEvents(goal_id, signal);
      if (signal.aborted) throw new ReasoningAbortError();
      const eligible = buildEligibleArtifactSources(events);
      const source = eligible.get(sha);
      if (!source) {
        return null;
      }

      const blob = await runScopedQuery(signal, timeoutMs, async (qSig) => {
        if (qSig.aborted) throw new ReasoningAbortError();
        const out = await artifactsPort.getArtifact(goal_id, sha, {
          tenant_id: tenantId,
          signal: qSig,
        });
        if (qSig.aborted) throw new ReasoningAbortError();
        return out;
      });
      if (signal.aborted) throw new ReasoningAbortError();
      if (blob === null) return null;

      // R54-02 (A1 #2 + A2 #2): the attached fingerprint must come from the VERIFIED raw
      // bytes, never a stamped echo of the requested sha. A compliant C2 validates content
      // integrity at read time (C2-ART-02); corrupt bytes fail closed before decode/replay.
      const rawBytes = typeof blob === "string" ? new TextEncoder().encode(blob) : blob;
      // R55-02 (A1 #2 + A2 #3): snapshot into a C5-owned copy BEFORE hashing and decoding so a
      // storage adapter that reuses/mutates its Uint8Array across the cooperative decode yields
      // can never detach the returned lines from the verified digest. The copy is synchronous,
      // so it captures the pre-mutation bytes atomically relative to the event loop.
      const ownedBytes = Uint8Array.from(rawBytes);
      // The repo node-shim types Hash.update() as string-only; the runtime accepts raw bytes.
      const hasher = createHash("sha256") as unknown as {
        update(data: Uint8Array): { digest(encoding: "hex"): string };
      };
      const actualSha = hasher.update(ownedBytes).digest("hex");
      if (signal.aborted) throw new ReasoningAbortError();
      if (actualSha !== sha) {
        // R55-01 (A1 #1 + A2 #2): a self-detected integrity failure is artifact_corrupt, not a
        // store outage — read_evidence returns artifact_corrupt + warn and ContextBuilder skips
        // only this block (C5-TOOL-01b [corrupt-blob] / C5-CTX-03).
        throw new ArtifactCorruptError();
      }

      const lines = await decodeArtifactLinesChunkedAsync(ownedBytes, signal);
      return {
        source,
        lines,
        tenant_id: tenantId,
        goal_id,
        artifact_id: sha,
        sha256: actualSha,
      };
    },

    async readEvent(goal_id, seq, signal): Promise<EventEnvelope | null> {
      if (signal.aborted) throw new ReasoningAbortError();
      if (typeof tenantId !== "string" || tenantId.length === 0) {
        throw new StoreUnavailableError();
      }
      // R53-05 (A2 #3): the getBySeq fast path must honor the snapshotted tenant binding too.
      if (
        typeof boundTenantId === "string" &&
        boundTenantId.length > 0 &&
        boundTenantId !== tenantId
      ) {
        throw new StoreUnavailableError();
      }
      if (eventsPort.getBySeq) {
        const getBySeq = eventsPort.getBySeq.bind(eventsPort);
        const found = await runScopedQuery(signal, timeoutMs, async (qSig) => {
          if (qSig.aborted) throw new ReasoningAbortError();
          const out = await getBySeq(tenantId, goal_id, seq, { signal: qSig });
          if (qSig.aborted) throw new ReasoningAbortError();
          return out;
        });
        if (signal.aborted) throw new ReasoningAbortError();
        if (!found || !isOwnedEvent(found, tenantId, goal_id)) {
          return null;
        }
        // R18-04 (Auditor 1 Imp #1 / C5-CTX-05): Verify getBySeq returned exact requested goal_seq.
        if (
          typeof found.goal_seq !== "number" ||
          !Number.isInteger(found.goal_seq) ||
          found.goal_seq !== seq
        ) {
          throw new StoreUnavailableError("event goal_seq mismatch");
        }
        return normalizeEvent(found);
      }
      const events = await loadEvents(goal_id, signal);
      if (signal.aborted) throw new ReasoningAbortError();
      return events.find((e) => e.goal_seq === seq) ?? null;
    },

    async listEvents(goal_id, signal): Promise<EventEnvelope[]> {
      return loadEvents(goal_id, signal);
    },
  };
}

export function createStoreTurnIndex(deps: StoreTurnIndexDeps): TurnIndexReader {
  // R8-04 (A2-C4) / R16-04 (A1 #4): Snapshot tenant_id, events port, fallback tenant binding, and timeout immutably at creation time.
  const tenantId = deps.tenant_id;
  const eventsPort = deps.events;
  const boundTenantId = eventsPort.bound_tenant_id;
  const timeoutMs = deps.query_timeout_ms ?? STORE_QUERY_TIMEOUT_MS;

  const loadEvents = async (goal_id: string, signal: AbortSignal): Promise<EventEnvelope[]> => {
    const raw = await runScopedQuery(signal, timeoutMs, (qSig) =>
      fetchGoalEventsFromPort(eventsPort, boundTenantId, tenantId, goal_id, qSig),
    );
    return filterOwnedEvents(raw, tenantId, goal_id);
  };

  return {
    async countTurnsStartedBefore(goal_id, phase, turn_id, signal): Promise<number> {
      const events = await loadEvents(goal_id, signal);
      const phaseStarts = events.filter(
        (e) => e.type === "agent.turn.started" && asRecord(e.payload)["phase"] === phase,
      );
      const current = phaseStarts.find((e) => asRecord(e.payload)["turn_id"] === turn_id);
      if (!current) {
        return phaseStarts.length;
      }
      return phaseStarts.filter((e) => e.goal_seq < current.goal_seq).length;
    },

    async targetOf(
      goal_id,
      signal,
    ): Promise<{ origin?: "fixture" | "external"; fixture: string; scenario: string | null }> {
      const events = await loadEvents(goal_id, signal);
      const received = events.find((e) => e.type === "goal.received");
      if (!received) {
        throw new StoreUnavailableError();
      }
      const target = asRecord(asRecord(received.payload)["target"]);
      const rawOrigin = target["origin"];
      const origin: "fixture" | "external" | undefined =
        rawOrigin === "fixture" || rawOrigin === "external" ? rawOrigin : undefined;
      return {
        ...(origin !== undefined ? { origin } : {}),
        fixture: asString(target["fixture"]),
        scenario: typeof target["scenario"] === "string" ? target["scenario"] : null,
      };
    },
  };
}
