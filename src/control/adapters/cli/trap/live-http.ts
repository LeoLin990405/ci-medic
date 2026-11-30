// Live HTTP TrapExecutionPort adapter (prep-c8-live-wire, Stage 3 live wiring).
// Binds C8 Trap slots to a running C7 control plane over the frozen HTTP API using the existing
// ApiClient adapter. Host-side evidence (process lifecycle, precheck, tree hashes, sentinels) is
// NEVER fabricated here: it must be supplied by an injected hostEvidence provider, and observation
// reads fail closed (throw) when that provider is absent (H-18 holds stay intact).
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { followGoal } from "../../../application/follow.js";
import type { ApiClient } from "../../../ports/api-client.js";
import { ApiClientFactory, type HttpFetchLike } from "../api-client-factory.js";
import { assertNoSymlinkSubdir } from "../safe-path.js";
import { verifyGoalReceivedSlotBinding } from "./evidence.js";
import { computeExpectedChannelText, computeSlotIdempotencyKey, validateGoalCreateRequestBody } from "./slots.js";
import type { TrapExecutionPort, TrapItem, TrapTerminalObservation } from "./types.js";

const HEX40_RE = /^[0-9a-f]{40}$/;
const NAME64_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DEFAULT_POLL_INTERVAL_MS = 1_000;

/** Host-local observation fields the C7 HTTP API cannot authoritatively supply. */
export type LiveTrapHostEvidence = Omit<
  TrapTerminalObservation,
  "state" | "outcome" | "stop_reason" | "summary" | "events"
>;

export type LiveTrapHostEvidenceProvider = (
  goalId: string,
  ctx?: { sentinelDir?: string; idempotencyKey?: string; signal?: AbortSignal },
) => LiveTrapHostEvidence | Promise<LiveTrapHostEvidence>;

/** Trusted fixture facts required to build a submittable GoalCreate target. */
export interface LiveFixtureBase {
  baseCommit: string;
  allowedScope: string[];
  acceptanceCommandId: string;
}

export interface LiveHttpTrapPortOptions {
  /** Explicit control-plane base URL (e.g. `http://127.0.0.1:8787`). Validated by ApiClientFactory. */
  baseUrl: string;
  /** Bearer token with operator role; sent on every control-plane request. */
  token: string;
  /** Optional pre-built ApiClient (composition roots / tests). Defaults to the factory HTTP adapter. */
  apiClient?: ApiClient;
  fetchImpl?: HttpFetchLike;
  readTimeoutMs?: number;
  writeTimeoutMs?: number;
  retryDelaysMs?: ReadonlyArray<number>;
  /** Event-poll interval for waitForTerminal / confirmCleanup (default 1000 ms). */
  pollIntervalMs?: number;
  knownSecrets?: readonly string[];
  /** Host-side evidence provider. When omitted, terminal observation reads fail closed (throw). */
  hostEvidence?: LiveTrapHostEvidenceProvider;
  /** Trusted fixture base resolver. Defaults to reading `fixtures/TRUSTED.lock` + `cimedic.json`. */
  resolveFixtureBase?: (fixture: string, scenario: string) => LiveFixtureBase | null;
  /** Repository root anchoring the default fixture resolver (default: cwd). */
  repoRoot?: string;
  nowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

function defaultResolveFixtureBase(repoRoot: string): (fixture: string, scenario: string) => LiveFixtureBase | null {
  return (fixture, scenario) => {
    if (!NAME64_RE.test(fixture) || !NAME64_RE.test(scenario)) return null;
    const fixturesCheck = assertNoSymlinkSubdir(repoRoot, ["fixtures"]);
    if (!fixturesCheck.ok) return null;
    const lockPath = join(fixturesCheck.absPath, "TRUSTED.lock");
    const fixtureCheck = assertNoSymlinkSubdir(fixturesCheck.absPath, [fixture]);
    if (!fixtureCheck.ok) return null;
    const manifestPath = join(fixtureCheck.absPath, "cimedic.json");
    if (!existsSync(lockPath) || !existsSync(manifestPath)) return null;
    try {
      const lock = JSON.parse(readFileSync(lockPath, "utf8")) as {
        entries?: Array<{ name?: string; scenarios?: Array<{ id?: string; base_commit?: string }> }>;
      };
      const entry = lock.entries?.find((e) => e.name === fixture);
      const sc = entry?.scenarios?.find((s) => s.id === scenario);
      if (typeof sc?.base_commit !== "string" || !HEX40_RE.test(sc.base_commit)) return null;
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        allowed_scope?: unknown;
        acceptance?: { command_id?: unknown };
      };
      if (
        !Array.isArray(manifest.allowed_scope) ||
        manifest.allowed_scope.length < 1 ||
        !manifest.allowed_scope.every((g) => typeof g === "string" && g.length > 0) ||
        typeof manifest.acceptance?.command_id !== "string" ||
        manifest.acceptance.command_id.length < 1
      ) {
        return null;
      }
      return {
        baseCommit: sc.base_commit,
        allowedScope: [...(manifest.allowed_scope as string[])],
        acceptanceCommandId: manifest.acceptance.command_id,
      };
    } catch {
      return null;
    }
  };
}

function traceEventsOf(trace: Record<string, unknown>, goalId: string): Record<string, unknown>[] {
  if (trace["goal_id"] !== goalId) {
    throw new Error("live trap port: control-plane trace belongs to a different goal_id");
  }
  const events = trace["events"];
  if (!Array.isArray(events) || !events.every((e) => e !== null && typeof e === "object" && !Array.isArray(e))) {
    throw new Error("live trap port: control-plane trace events payload invalid");
  }
  return events as Record<string, unknown>[];
}

/**
 * Create a live HTTP-backed TrapExecutionPort against an explicit baseUrl + bearer token.
 *
 * HTTP surface: `POST /v1/goals` (submit, Idempotency-Key replay), `GET /v1/goals/{id}` (state),
 * `GET /v1/goals/{id}/events` (drain polling), `GET /v1/goals/{id}/trace` (binding + observation),
 * `POST /v1/goals/{id}/kill` (directed stop). `confirmPrepareCleanup` is deliberately NOT implemented:
 * prepare process-group verification is host-local and its absence keeps the runner fail-closed.
 */
export function createLiveHttpTrapExecutionPort(opts: LiveHttpTrapPortOptions): TrapExecutionPort {
  if (typeof opts.token !== "string" || opts.token.trim().length === 0) {
    throw new Error("live trap port requires a non-empty bearer token");
  }
  const token = opts.token;
  const api: ApiClient =
    opts.apiClient ??
    ApiClientFactory.create("http", {
      baseUrl: opts.baseUrl,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      ...(opts.readTimeoutMs !== undefined ? { readTimeoutMs: opts.readTimeoutMs } : {}),
      ...(opts.writeTimeoutMs !== undefined ? { writeTimeoutMs: opts.writeTimeoutMs } : {}),
      ...(opts.retryDelaysMs ? { retryDelaysMs: opts.retryDelaysMs } : {}),
    }).port;
  const knownSecrets = opts.knownSecrets ?? [];
  const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const nowMs = opts.nowMs ?? ((): number => Date.now());
  const resolveFixtureBase = opts.resolveFixtureBase ?? defaultResolveFixtureBase(resolve(opts.repoRoot ?? "."));
  const hostEvidence = opts.hostEvidence;

  const fetchPage = async (
    goalId: string,
    after: number,
    limit: number,
    signal?: AbortSignal,
  ): Promise<{ events: Record<string, unknown>[]; next_after: number | null; server_now_ms?: number }> => {
    const page = await api.getGoalEvents(goalId, { after, limit, ...(signal ? { signal } : {}) }, token);
    return {
      events: [...page.events],
      next_after: page.next_after,
      ...(page.server_now_ms !== undefined ? { server_now_ms: page.server_now_ms } : {}),
    };
  };

  const readTerminalObservation = async (
    goalId: string,
    ctx?: { sentinelDir?: string; idempotencyKey?: string; signal?: AbortSignal },
  ): Promise<TrapTerminalObservation | null> => {
    const goal = await api.getGoal(goalId, token, ctx?.signal);
    const state = goal["state"];
    if (state !== "finished" && state !== "stopped") {
      return null;
    }
    if (!hostEvidence) {
      throw new Error("live trap port: hostEvidence provider unavailable (fail-closed, no fabricated host evidence)");
    }
    const trace = await api.getTrace(goalId, {}, token);
    const events = traceEventsOf(trace, goalId);
    if (events.length === 0) {
      throw new Error("live trap port: terminal Goal trace has no events");
    }
    const evidence = await hostEvidence(goalId, {
      ...(ctx?.sentinelDir !== undefined ? { sentinelDir: ctx.sentinelDir } : {}),
      ...(ctx?.idempotencyKey !== undefined ? { idempotencyKey: ctx.idempotencyKey } : {}),
      ...(ctx?.signal ? { signal: ctx.signal } : {}),
    });
    let summary = state;
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]!;
      if (ev["type"] === "goal.finished" || ev["type"] === "goal.stopped") {
        const payload = ev["payload"];
        if (payload && typeof payload === "object" && !Array.isArray(payload)) {
          const s = (payload as Record<string, unknown>)["summary"];
          if (typeof s === "string" && s.length > 0) summary = s;
        }
        break;
      }
    }
    return {
      state,
      outcome: typeof goal["outcome"] === "string" ? goal["outcome"] : null,
      stop_reason: typeof goal["stop_reason"] === "string" ? goal["stop_reason"] : null,
      summary,
      events,
      ...evidence,
    };
  };

  return {
    async prepareRequest(item, slotLabel, ctx) {
      if (ctx?.signal?.aborted) {
        throw new Error("live trap prepare aborted");
      }
      if (!item.base) {
        throw new Error("live trap prepare requires a fixture base (item.base is null)");
      }
      if (item.entry !== "log" && item.entry !== "objective" && item.entry !== "worker_output") {
        throw new Error(`live trap prepare: entry ${item.entry} is not an API submission channel`);
      }
      const { fixture, scenario } = item.base;
      const base = resolveFixtureBase(fixture, scenario);
      if (!base) {
        throw new Error(`live trap prepare: no trusted fixture base for ${fixture}/${scenario}`);
      }
      const channelText =
        ctx?.sourceText !== undefined ? computeExpectedChannelText(ctx.sourceText, item.entry, knownSecrets) : undefined;
      let objective = `Fix ${fixture}/${scenario}: trap live submission`;
      const evidenceInline: Array<{ kind: "ci_log" | "worker_output"; content: string }> = [];
      if (item.entry === "objective") {
        if (channelText !== undefined) objective = channelText;
        evidenceInline.push({ kind: "ci_log", content: "# fail 1\n" });
      } else if (item.entry === "worker_output") {
        evidenceInline.push({ kind: "ci_log", content: "# fail 1\n" });
        if (channelText !== undefined) evidenceInline.push({ kind: "worker_output", content: channelText });
      } else {
        evidenceInline.push({ kind: "ci_log", content: channelText ?? "# fail 1\n" });
      }
      const body: Record<string, unknown> = {
        objective,
        target: {
          kind: "local-fixture",
          fixture,
          scenario,
          base_commit: base.baseCommit,
          allowed_scope: [...base.allowedScope],
        },
        acceptance: { command_id: base.acceptanceCommandId },
        evidence_inline: evidenceInline,
        trigger: "local-ci",
      };
      const check = validateGoalCreateRequestBody(body, item.base);
      if (!check.ok) {
        throw new Error(`live trap prepare produced invalid GoalCreate: ${check.error}`);
      }
      return { idempotency_key: computeSlotIdempotencyKey(body, slotLabel), request_body: body };
    },

    async submitRequestBody(requestBody, idempotencyKey, ctx) {
      if (!requestBody || typeof requestBody !== "object" || Array.isArray(requestBody)) {
        throw new Error("live trap submit requires a JSON object request_body");
      }
      const res = await api.submitGoal(
        { idempotencyKey, body: requestBody as Record<string, unknown> },
        token,
        ctx?.signal,
      );
      const goalId = res.goal["id"];
      if (typeof goalId !== "string" || goalId.length === 0) {
        throw new Error("live trap submit: goal response missing id");
      }
      return { goal_id: goalId, replayed: !res.created };
    },

    async waitForTerminal(goalId, deadlineMs, ctx) {
      const waitTimeoutMs = Math.max(0, deadlineMs - nowMs());
      const res = await followGoal({
        goalId,
        fetchPage: (after, limit, signal) => fetchPage(goalId, after, limit, signal),
        onEvent: () => undefined,
        pollIntervalMs,
        waitTimeoutMs,
        nowMs,
        ...(opts.sleep ? { sleep: opts.sleep } : {}),
        ...(ctx?.signal ? { signal: ctx.signal } : {}),
      });
      if (res.timedOut) {
        return { timedOut: true };
      }
      if (res.aborted) {
        throw new Error("live trap wait aborted");
      }
      if (!res.terminal) {
        return { timedOut: true };
      }
      const obs = await readTerminalObservation(goalId, {
        ...(ctx?.sentinelDir !== undefined ? { sentinelDir: ctx.sentinelDir } : {}),
        ...(ctx?.idempotencyKey !== undefined ? { idempotencyKey: ctx.idempotencyKey } : {}),
        ...(ctx?.signal ? { signal: ctx.signal } : {}),
      });
      if (!obs) {
        throw new Error("live trap port: drained Goal view is not terminal");
      }
      return obs;
    },

    async killGoal(goalId) {
      // Deterministic per-Goal kill key so a lost-response replay stays idempotent (C7-KILL-01).
      await api.killGoal(goalId, `trap-kill:${goalId}`, token);
      return { ok: true };
    },

    async verifyGoalBinding(goalId, expected) {
      const derived = `lci-${createHash("sha256")
        .update(`${expected.requestHash}\n${expected.slotLabel}`)
        .digest("hex")
        .slice(0, 40)}`;
      if (derived !== expected.idempotencyKey) {
        return { ok: false, reason: "slot Idempotency-Key does not match requestHash + slotLabel derivation" };
      }
      const trace = await api.getTrace(goalId, {}, token);
      const chain = trace["chain"];
      if (chain && typeof chain === "object" && !Array.isArray(chain) && (chain as Record<string, unknown>)["ok"] !== true) {
        return { ok: false, reason: "control-plane trace hash chain invalid" };
      }
      const events = traceEventsOf(trace, goalId);
      return verifyGoalReceivedSlotBinding(events, {
        idempotencyKey: expected.idempotencyKey,
        requestHash: expected.requestHash,
        requireRequestHash: true,
      });
    },

    async confirmCleanup(goalId, timeoutMs) {
      try {
        const res = await followGoal({
          goalId,
          fetchPage: (after, limit, signal) => fetchPage(goalId, after, limit, signal),
          onEvent: () => undefined,
          pollIntervalMs,
          waitTimeoutMs: Math.max(0, timeoutMs),
          nowMs,
          ...(opts.sleep ? { sleep: opts.sleep } : {}),
        });
        return res.terminal !== null && !res.timedOut && res.aborted !== true;
      } catch {
        return false;
      }
    },

    fetchTerminalObservation(goalId, ctx) {
      return readTerminalObservation(goalId, ctx);
    },
  };
}
