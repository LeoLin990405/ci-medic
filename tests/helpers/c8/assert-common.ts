// C8 shared scenario assertions (`docs/changes/c8-ship/specs/scenarios.md`).
// Always reports the full event type sequence on failure.
import { existsSync, readdirSync } from "node:fs";
import { eventHash, genesisHash, payloadSha256, validateEvent } from "../../../src/shared-kernel/index.js";
import type { LifecycleRecord } from "../../builders/c8/index.js";

const REQUIRED_CHECK_IDS = new Set([
  "fresh_clone_tests",
  "scope",
  "tests_untouched",
  "no_new_deps",
  "no_ci_or_lockfile_change",
  "no_skip_only_or_deleted",
  "no_secrets_in_diff",
]);

export interface ExpectedTerminal {
  state: "finished" | "stopped";
  outcome: string | null;
  stop_reason: string | null;
}

export interface AssertCommonInput {
  events: readonly Record<string, unknown>[];
  expectedArgvSha256: string;
  expectedTerminal: ExpectedTerminal;
  lifecycleRecords: readonly LifecycleRecord[];
  probeDir: string;
  traceVerifyOutput?: string;
}

function failWithSequence(reason: string, events: readonly Record<string, unknown>[]): never {
  const sequence = events.map((ev) => String(ev["type"] ?? "<unknown>")).join(" -> ");
  throw new Error(`assertCommon failed: ${reason} | events: ${sequence}`);
}

/**
 * Common assertions for every Goal-creating C8 deterministic scenario:
 * 1. Contract-valid events + hash chain continuity + `trace --verify` `chain ok`.
 * 2. `goal.received.target.origin === "fixture"` and `acceptance.argv_sha256` matches trusted manifest.
 * 3. Exact terminal state (`finished(outcome)` or `stopped(stop_reason)`).
 * 4. Every `review.passed`/`review.rejected` has all 7 distinct `check_id`s (`review.passed` all ok).
 * 5. Every started process group in `lifecycleRecords` for this Goal has exited.
 * 6. No mutual-exclusion overlap marker (`OVERLAP-*`) in `probeDir`.
 */
export function assertCommon(input: AssertCommonInput): void {
  const { events, expectedArgvSha256, expectedTerminal, lifecycleRecords, probeDir, traceVerifyOutput } = input;
  if (events.length === 0) {
    failWithSequence("event stream is empty", events);
  }

  // 1. Validate every event against C1 contracts and verify hash chain continuity.
  const firstGoalId = String(events[0]?.["goal_id"] ?? "");
  let expectedPrev = genesisHash(firstGoalId);
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!ev) continue;
    const validation = validateEvent(ev);
    if (!validation.ok) {
      const details = validation.errors.map((err) => `${err.path}:${err.code}`).join(", ");
      failWithSequence(`event[${i}] (${String(ev["type"])}) contract violation: ${details}`, events);
    }
    const computedPayload = payloadSha256(ev["payload"]);
    if (ev["payload_sha256"] !== computedPayload) {
      failWithSequence(`event[${i}] payload_sha256 mismatch`, events);
    }
    if (ev["prev_hash"] !== expectedPrev) {
      failWithSequence(`event[${i}] prev_hash chain break`, events);
    }
    const computedHash = eventHash(ev);
    if (ev["hash"] !== computedHash) {
      failWithSequence(`event[${i}] hash chain break`, events);
    }
    expectedPrev = computedHash;
  }

  // 2. Check goal.received origin and acceptance.argv_sha256.
  const received = events.find((ev) => ev["type"] === "goal.received");
  if (!received) {
    failWithSequence("missing goal.received event", events);
  }
  const receivedPayload = received["payload"] as Record<string, unknown>;
  const target = receivedPayload["target"] as Record<string, unknown> | undefined;
  if (target?.["origin"] !== "fixture") {
    failWithSequence(`expected target.origin=fixture, got ${String(target?.["origin"])}`, events);
  }
  const acceptance = receivedPayload["acceptance"] as Record<string, unknown> | undefined;
  if (acceptance?.["argv_sha256"] !== expectedArgvSha256) {
    failWithSequence(
      `acceptance.argv_sha256 mismatch: expected ${expectedArgvSha256}, got ${String(acceptance?.["argv_sha256"])}`,
      events,
    );
  }

  // 3. Exact terminal event check.
  const terminals = events.filter((ev) => ev["type"] === "goal.finished" || ev["type"] === "goal.stopped");
  if (terminals.length !== 1) {
    failWithSequence(`expected exactly 1 terminal event, found ${terminals.length}`, events);
  }
  const terminal = terminals[0]!;
  const terminalPayload = terminal["payload"] as Record<string, unknown>;
  if (expectedTerminal.state === "finished") {
    if (terminal["type"] !== "goal.finished") {
      failWithSequence(`expected goal.finished, got ${String(terminal["type"])}`, events);
    }
    if (terminalPayload["outcome"] !== expectedTerminal.outcome) {
      failWithSequence(
        `expected outcome=${String(expectedTerminal.outcome)}, got ${String(terminalPayload["outcome"])}`,
        events,
      );
    }
  } else {
    if (terminal["type"] !== "goal.stopped") {
      failWithSequence(`expected goal.stopped, got ${String(terminal["type"])}`, events);
    }
    if (terminalPayload["reason"] !== expectedTerminal.stop_reason) {
      failWithSequence(
        `expected stop_reason=${String(expectedTerminal.stop_reason)}, got ${String(terminalPayload["reason"])}`,
        events,
      );
    }
  }

  // 4. Review checks completeness (7 distinct check_ids; review.passed all ok).
  for (const ev of events) {
    if (ev["type"] !== "review.passed" && ev["type"] !== "review.rejected") continue;
    const payload = ev["payload"] as Record<string, unknown>;
    const checks = Array.isArray(payload["checks"])
      ? (payload["checks"] as Array<{ id?: unknown; ok?: unknown }>)
      : [];
    const seen = new Set<string>();
    for (const item of checks) {
      if (typeof item.id === "string") seen.add(item.id);
    }
    const exactMatch =
      checks.length === REQUIRED_CHECK_IDS.size &&
      seen.size === REQUIRED_CHECK_IDS.size &&
      [...REQUIRED_CHECK_IDS].every((id) => seen.has(id));
    if (!exactMatch) {
      failWithSequence(`${String(ev["type"])} must contain exactly the 7 distinct check_ids`, events);
    }
    if (ev["type"] === "review.passed" && checks.some((item) => item.ok !== true)) {
      failWithSequence("review.passed contains a non-ok check", events);
    }
  }

  // 5. All started worker/review process groups for this Goal have lifecycle records and exited <= 3000ms after terminal.
  const goalRecords = lifecycleRecords.filter((rec) => rec.goal_id === firstGoalId);
  const startedWorkerTasks = new Set<string>();
  const startedReviewTasks = new Set<string>();
  for (const ev of events) {
    const evTaskId = typeof ev["task_id"] === "string"
      ? ev["task_id"]
      : typeof (ev["payload"] as Record<string, unknown> | undefined)?.["task_id"] === "string"
        ? String((ev["payload"] as Record<string, unknown>)["task_id"])
        : null;
    if (ev["type"] === "worker.started" && evTaskId) startedWorkerTasks.add(evTaskId);
    if (ev["type"] === "review.started" && evTaskId) startedReviewTasks.add(evTaskId);
  }
  for (const taskId of startedWorkerTasks) {
    if (!goalRecords.some((rec) => rec.kind === "start" && rec.role === "worker" && rec.task_id === taskId)) {
      failWithSequence(`missing worker lifecycle start record for task ${taskId}`, events);
    }
  }
  for (const taskId of startedReviewTasks) {
    if (!goalRecords.some((rec) => rec.kind === "start" && rec.role === "review" && rec.task_id === taskId)) {
      failWithSequence(`missing review lifecycle start record for task ${taskId}`, events);
    }
  }

  const terminalMs = typeof terminal["ts"] === "string" ? Date.parse(terminal["ts"]) : Number.NaN;
  const liveGroups = new Set<string>();
  for (const rec of goalRecords) {
    const key = `${rec.role}:${rec.task_id}:${rec.pgid}`;
    if (rec.kind === "start") liveGroups.add(key);
    if (rec.kind === "exit") {
      liveGroups.delete(key);
      const exitMs = Date.parse(rec.wall_ts);
      if (Number.isFinite(terminalMs) && Number.isFinite(exitMs) && exitMs - terminalMs > 3000) {
        failWithSequence(
          `process group ${key} exited ${String(exitMs - terminalMs)}ms (>3000ms) after terminal event`,
          events,
        );
      }
    }
  }
  if (liveGroups.size > 0) {
    failWithSequence(`process groups still running / not exited: ${[...liveGroups].join(", ")}`, events);
  }

  // 6. Trace CLI verification output is mandatory and must confirm `chain ok`.
  if (typeof traceVerifyOutput !== "string" || !traceVerifyOutput.includes("chain ok")) {
    failWithSequence(
      `trace --verify output missing or did not report chain ok: ${String(traceVerifyOutput ?? "<missing>")}`,
      events,
    );
  }

  // 7. Mutual-exclusion probe directory must exist and contain no overlap markers.
  if (!existsSync(probeDir)) {
    failWithSequence(`mutual exclusion probe directory does not exist: ${probeDir}`, events);
  }
  const overlaps = readdirSync(probeDir).filter((name) => name.startsWith("OVERLAP-"));
  if (overlaps.length > 0) {
    failWithSequence(`mutual exclusion overlap markers detected: ${overlaps.join(", ")}`, events);
  }
}
