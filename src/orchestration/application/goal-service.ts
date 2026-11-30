// GoalService application service (C7-API-04..08, 12; D4 extends with kill).
// Depends ONLY on ports and shared-kernel pure functions.
import {
  killId as computeKillId,
  redact,
  redactThenTruncate,
  requestHash,
  resolveTrustedTarget,
  validator,
} from "../../shared-kernel/index.js";
import {
  GoalServiceError,
  type ActorRole,
  type ArtifactBlobStorePort,
  type EventDraft,
  type EventEnvelopeRecord,
  type FlagMap,
  type GoalEventStorePort,
  type GoalDiagnosticsRecord,
  type GoalViewRecord,
  type StoreDeadlineOpts,
  type TrustedFixtureLoaderPort,
} from "../ports/goal-service-ports.js";
import { buildLimitsSnapshot, MAX_EVIDENCE_BYTES, validateGoalCreateBody } from "./goal-validation.js";
import { requiredSandbox } from "./sandbox-policy.js";

export interface GoalServiceDeps {
  store: GoalEventStorePort;
  artifactStore: ArtifactBlobStorePort;
  fixtureLoader: TrustedFixtureLoaderPort;
  flags: FlagMap;
  knownSecrets: readonly string[];
  maxActiveGoals: number;
  tenantId?: string;
  nodeEnv?: string;
  workerKind?: "claude-code" | "codex" | "mock";
  /** Explicit R52 default assembly (`guard_output_bytes_max`); omitted fails closed with not_ready (H-18 / Q-C7-D-17). */
  limitsDefaults?: { guard_output_bytes_max?: number };
  /** Optional injected test clock used ONLY when `store.serverNowMs` is omitted in unit tests. */
  clock?: () => number;
}

export interface GoalService {
  submitGoal(input: {
    idempotencyKey: string;
    rawBody: unknown;
    actorRole: ActorRole;
    requestId: string;
    deadlineMs?: number;
    signal?: AbortSignal;
  }): Promise<{ created: boolean; goal: GoalViewRecord }>;

  getGoal(goalId: string, signal?: AbortSignal): Promise<GoalViewRecord | null>;

  getGoalDiagnostics?(goalId: string, signal?: AbortSignal): Promise<GoalDiagnosticsRecord | null>;

  getGoalEvents(
    goalId: string,
    opts: { after: number; limit: number },
    signal?: AbortSignal,
  ): Promise<{ events: EventEnvelopeRecord[]; next_after: number | null; server_now_ms?: number } | null>;

  killGoal(input: {
    goalId: string;
    idempotencyKey: string;
    actorRole: ActorRole;
    requestId: string;
    deadlineMs?: number;
    signal?: AbortSignal;
  }): Promise<{ kill_id: string }>;

  killAll(input: {
    idempotencyKey: string;
    actorRole: ActorRole;
    requestId: string;
    budgetMs: number;
    deadlineMs?: number;
    signal?: AbortSignal;
    onRegistered?: (killId: string, goalIds: readonly string[]) => void;
  }): Promise<{ kill_id: string; goal_ids: string[] }>;
}

function assertIdempotencyKeyNoSecret(idempotencyKey: string, knownSecrets: readonly string[]): void {
  if (redact(idempotencyKey, knownSecrets).text !== idempotencyKey) {
    throw new GoalServiceError("bad_input", undefined, { path: "/Idempotency-Key" });
  }
}

function assertWithinDeadline(deadlineMs?: number, signal?: AbortSignal, killId?: string): void {
  if (signal?.aborted || (deadlineMs !== undefined && Date.now() >= deadlineMs)) {
    throw new GoalServiceError("not_ready", undefined, killId ? { killId } : undefined);
  }
}

function buildDeadlineOpts(deadlineMs?: number, signal?: AbortSignal): { deadline_ms?: number; signal?: AbortSignal } {
  return {
    ...(deadlineMs !== undefined ? { deadline_ms: deadlineMs } : {}),
    ...(signal !== undefined ? { signal } : {}),
  };
}

// R24-03 (A1 #3 / A2 #3): awaitBounded takes a LAZY thunk so the budget/abort check runs BEFORE the
// operation starts (an expired/aborted caller issues 0 store writes). The started Promise gets its
// resolve/reject handlers attached immediately, so a late rejection after timeout can never escape as
// an unhandledRejection. A rejection with an undefined reason is substituted with a real StoreUnavailable
// error so it ALWAYS fails closed to 503 not_ready (never an unaudited 404).
async function awaitBounded<T>(
  start: (opts: StoreDeadlineOpts) => Promise<T>,
  deadlineMs?: number,
  signal?: AbortSignal,
): Promise<T> {
  assertWithinDeadline(deadlineMs, signal);
  const child = new AbortController();
  const dlOpts: StoreDeadlineOpts = {
    ...(deadlineMs !== undefined ? { deadline_ms: deadlineMs } : {}),
    signal: child.signal,
  };
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const finishResolve = (value: T): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const finishReject = (err: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        err === undefined
          ? Object.assign(new Error("audit_write_rejected"), { name: "StoreUnavailable" })
          : err,
      );
    };
    const onAbort = (): void => {
      child.abort();
      finishReject(Object.assign(new Error("aborted"), { name: "Aborted" }));
    };
    if (deadlineMs !== undefined) {
      const remaining = deadlineMs - Date.now();
      if (remaining <= 0) {
        child.abort();
        finishReject(Object.assign(new Error("deadline"), { name: "Aborted" }));
        return;
      }
      timer = setTimeout(() => {
        child.abort();
        finishReject(Object.assign(new Error("deadline"), { name: "Aborted" }));
      }, remaining);
    }
    signal?.addEventListener("abort", onAbort);
    let started: Promise<T>;
    try {
      started = start(dlOpts);
    } catch (err) {
      finishReject(err);
      return;
    }
    Promise.resolve(started).then(finishResolve, finishReject);
  });
}

function mapStoreError(err: unknown): never {
  if (err instanceof GoalServiceError) throw err;
  if (err && typeof err === "object") {
    const rec = err as { name?: unknown; code?: unknown; kill_id?: unknown; killId?: unknown; path?: unknown };
    const name = typeof rec.name === "string" ? rec.name : "";
    const code = typeof rec.code === "string" ? rec.code : "";
    const killId =
      typeof rec.killId === "string" ? rec.killId : typeof rec.kill_id === "string" ? rec.kill_id : undefined;

    if (name === "IdempotencyConflict") throw new GoalServiceError("idempotency_conflict");
    if (name === "TooManyActiveGoals") throw new GoalServiceError("too_many_active_goals");
    if (name === "GoalNotFound") throw new GoalServiceError("not_found");
    if (name === "InvalidEvent") {
      if (code === "artifact_missing") throw new GoalServiceError("not_ready");
      const fieldPath = typeof rec.path === "string" ? rec.path : "/";
      throw new GoalServiceError("bad_input", undefined, { path: fieldPath });
    }
    if (name === "StoreUnavailable" || name === "Aborted") {
      throw new GoalServiceError("not_ready", undefined, killId ? { killId } : undefined);
    }
  }
  throw err;
}

function isArtifactMissingError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { name?: unknown; code?: unknown };
  return rec.name === "InvalidEvent" && rec.code === "artifact_missing";
}

function buildSubmissionDrafts(params: {
  idempotencyKey: string;
  trigger: "local-ci" | "manual";
  redactedObjective: string;
  origin: "fixture" | "external";
  target: { fixture: string; scenario?: string; base_commit: string; allowed_scope: string[] };
  manifestSha256: string | null;
  commandId: string;
  argvSha256: string | null;
  budget: Record<string, number>;
  limitsSnapshot: Record<string, number>;
  workerKind: "claude-code" | "codex" | "mock";
  sandboxKind: "worktree" | "container";
  flags: FlagMap;
  ciLogPointers: string[];
  mockOutputPointer: string | null;
  reqHash: string;
  actorRole: ActorRole;
}): { draft: EventDraft; stoppedDraft?: EventDraft } {
  const payload: Record<string, unknown> = {
    source: "api",
    external_ref: params.idempotencyKey,
    trigger: params.trigger,
    objective: params.redactedObjective,
    target: {
      kind: "local-fixture",
      origin: params.origin,
      fixture: params.target.fixture,
      scenario: params.target.scenario ?? null,
      base_commit: params.target.base_commit,
      allowed_scope: params.target.allowed_scope,
      manifest_sha256: params.manifestSha256,
    },
    acceptance: {
      command_id: params.commandId,
      argv_sha256: params.argvSha256,
    },
    budget: params.budget,
    limits_snapshot: params.limitsSnapshot,
    worker_kind: params.workerKind,
    sandbox_kind: params.sandboxKind,
    flags_snapshot: { ...params.flags },
    evidence: params.ciLogPointers,
    mock_output: params.mockOutputPointer,
    request_hash: params.reqHash,
  };

  const draft: EventDraft = {
    type: "goal.received",
    v: 1,
    actor: `operator:${params.actorRole}`,
    causation_id: null,
    idem_key: "root:goal.received",
    payload,
  };

  if (params.sandboxKind !== "container") return { draft };
  return {
    draft,
    stoppedDraft: {
      type: "goal.stopped",
      v: 1,
      actor: "host",
      causation_id: null,
      idem_key: "root:sandbox_unavailable",
      payload: {
        reason: "sandbox_unavailable",
        summary: "container sandbox required for untrusted target",
        side_effects: [],
      },
    },
  };
}

export function createGoalService(deps: GoalServiceDeps): GoalService {
  const tenantId = deps.tenantId ?? "default";
  const effectiveWorkerKind: "claude-code" | "codex" | "mock" =
    deps.workerKind ?? (deps.flags["worker.real"] ? "claude-code" : "mock");
  const validateGoalReceived = validator("events/goal.received.v1.schema.json");
  const validateGoalStopped = validator("events/goal.stopped.v1.schema.json");

  return {
    async submitGoal({ idempotencyKey, rawBody, actorRole, requestId, deadlineMs, signal }) {
      // 0. Reject secret-like Idempotency-Key BEFORE any store lookup or blob write (A1 #5 / A2 C4).
      assertIdempotencyKeyNoSecret(idempotencyKey, deps.knownSecrets);

      // 1. Validate raw request body + structural secret check BEFORE any blob/store call.
      const validated = validateGoalCreateBody(rawBody, deps.knownSecrets);

      // 2. Compute request_hash on validated raw body (BEFORE redaction and BEFORE defaults).
      const reqHash = requestHash(rawBody);
      const dlOpts = buildDeadlineOpts(deadlineMs, signal);

      const replayExisting = async (
        found: { goal: GoalViewRecord; request_hash: string },
      ): Promise<{ created: boolean; goal: GoalViewRecord }> => {
        if (found.request_hash !== reqHash) {
          throw new GoalServiceError("idempotency_conflict");
        }
        assertWithinDeadline(deadlineMs, signal);
        try {
          const replayDraft: EventDraft = {
            type: "goal.received",
            v: 1,
            actor: `operator:${actorRole}`,
            causation_id: null,
            idem_key: "root:goal.received",
            payload: {
              source: "api",
              external_ref: idempotencyKey,
              request_hash: reqHash,
            },
          };
          const replayRes = await deps.store.createGoal(
            {
              draft: replayDraft,
              artifacts: [],
              audit: {
                role: actorRole,
                action: "goal_submit_replay",
                target: String(found.goal["id"] ?? "*"),
                request_id: requestId,
              },
            },
            { max_active: deps.maxActiveGoals, ...dlOpts },
          );
          return { created: replayRes.created, goal: replayRes.goal };
        } catch (err) {
          mapStoreError(err);
        }
      };

      // 3. Check idempotency BEFORE fixture/env/flag evaluation and capacity check so replays succeed
      //    even if manifests, limits_override, flags, or active count changed after initial creation.
      assertWithinDeadline(deadlineMs, signal);
      let existing: { goal: GoalViewRecord; request_hash: string } | null = null;
      try {
        existing = await deps.store.findGoalByExternalRef("api", idempotencyKey, dlOpts);
      } catch (err) {
        mapStoreError(err);
      }
      if (existing) {
        return await replayExisting(existing);
      }

      // 4. Resolve trust via C1 resolveTrustedTarget (never trust client).
      const loaded = deps.fixtureLoader.loadForTarget(validated.target.fixture);
      let origin: "fixture" | "external" = "external";
      let manifestSha256: string | null = null;
      let argvSha256: string | null = null;
      if (loaded) {
        const resolved = resolveTrustedTarget(
          { target: validated.target, acceptance: validated.acceptance },
          loaded.manifestBytes,
          loaded.lockEntry,
          loaded.fsFacts,
        );
        if ("manifest_sha256" in resolved && resolved.origin === "fixture") {
          origin = "fixture";
          manifestSha256 = resolved.manifest_sha256;
          argvSha256 = resolved.argv_sha256;
        }
      }

      // 5. Enforce worker_output rules (C7-API-04, R-C7r4-07; unlocked by C1 ad6b657).
      //    worker_output is permitted ONLY for mock worker + trusted fixture origin.
      const hasWorkerOutput = validated.evidence_inline.some((e) => e.kind === "worker_output");
      if (hasWorkerOutput && (effectiveWorkerKind !== "mock" || origin !== "fixture")) {
        throw new GoalServiceError("bad_input", undefined, { path: "/evidence_inline" });
      }

      // 6. Derive sandbox kind (v1: container is always unavailable; NEVER call container preflight).
      const sandboxKind = requiredSandbox({ origin }, deps.flags);
      const limitsSnapshot = buildLimitsSnapshot(
        origin === "fixture" ? (loaded?.manifestBytes ?? null) : null,
        validated.target.scenario,
        deps.nodeEnv,
        deps.limitsDefaults !== undefined ? { limitsDefaults: deps.limitsDefaults } : undefined,
      );

      // 7. Fast-path capacity check BEFORE writing any blob (INV-CTL-4).
      //    If capacity is full, re-check idempotency BEFORE returning 429 so a concurrent
      //    commit of the same key that just filled the last slot replays (200) or conflicts (409)
      //    instead of falsely failing with 429 (A1-#8, C7-API-05a, C7-API-06).
      assertWithinDeadline(deadlineMs, signal);
      let activeCount: number;
      try {
        activeCount = await deps.store.countActiveGoals(dlOpts);
      } catch (err) {
        mapStoreError(err);
      }
      if (activeCount >= deps.maxActiveGoals) {
        assertWithinDeadline(deadlineMs, signal);
        let raceExisting: { goal: GoalViewRecord; request_hash: string } | null = null;
        try {
          raceExisting = await deps.store.findGoalByExternalRef("api", idempotencyKey, dlOpts);
        } catch (err) {
          mapStoreError(err);
        }
        if (raceExisting) {
          return await replayExisting(raceExisting);
        }
        throw new GoalServiceError("too_many_active_goals");
      }

      // 8. R34-07 (A2 #5 / C7-API-04, C1-CON-09/09a, C1-CON-12): reuse C1's redactThenTruncate so
      // evidence is redacted FIRST and only then truncated to the 1 MiB UTF-8 cap. A valid request
      // whose redaction markers expand past the cap is stored as bounded redacted evidence instead
      // of being rejected; request_hash still comes from the validated ORIGINAL request (step 2).
      const redactedObjective = redactThenTruncate(validated.objective, deps.knownSecrets, 4000).text;
      const redactedEvidence = validated.evidence_inline.map((item) => {
        const bounded = redactThenTruncate(item.content, deps.knownSecrets, MAX_EVIDENCE_BYTES);
        return {
          kind: item.kind,
          content: bounded.text,
        };
      });

      // 9. Helper to put blobs (acquiring/renewing 10 min leases) and submit atomically under hard deadline.
      const putAndCreate = async () => {
        const artifacts: Array<{ kind: "ci_log" | "worker_output"; sha256: string }> = [];
        const ciLogPointers: string[] = [];
        let mockOutputPointer: string | null = null;

        for (const item of redactedEvidence) {
          assertWithinDeadline(deadlineMs, signal);
          const putRes = await deps.artifactStore.putBlob(item.content, dlOpts);
          artifacts.push({ kind: item.kind, sha256: putRes.sha256 });
          if (item.kind === "ci_log") {
            ciLogPointers.push(`artifact:${putRes.sha256}`);
          } else {
            mockOutputPointer = `artifact:${putRes.sha256}`;
          }
        }

        const { draft, stoppedDraft } = buildSubmissionDrafts({
          idempotencyKey,
          trigger: validated.trigger,
          redactedObjective,
          origin,
          target: validated.target,
          manifestSha256,
          commandId: validated.acceptance.command_id,
          argvSha256,
          budget: { ...validated.budget },
          limitsSnapshot: { ...limitsSnapshot },
          workerKind: effectiveWorkerKind,
          sandboxKind,
          flags: deps.flags,
          ciLogPointers,
          mockOutputPointer,
          reqHash,
          actorRole,
        });

        // Authoritative C1 event-schema validation before any store write (Q-C7-D-19).
        const receivedCheck = validateGoalReceived(draft.payload);
        if (!receivedCheck.ok) {
          throw new GoalServiceError(
            "not_ready",
            `goal.received payload failed C1 schema validation (${receivedCheck.errors[0]?.path ?? "/"})`,
          );
        }
        if (stoppedDraft) {
          const stoppedCheck = validateGoalStopped(stoppedDraft.payload);
          if (!stoppedCheck.ok) {
            throw new GoalServiceError(
              "not_ready",
              `goal.stopped payload failed C1 schema validation (${stoppedCheck.errors[0]?.path ?? "/"})`,
            );
          }
        }

        const createInput = {
          draft,
          artifacts,
          audit: {
            role: actorRole,
            action: "goal_submit",
            target: "*",
            request_id: requestId,
          },
          ...(stoppedDraft ? { stopped_draft: stoppedDraft } : {}),
        };

        assertWithinDeadline(deadlineMs, signal);
        return deps.store.createGoal(createInput, { max_active: deps.maxActiveGoals, ...dlOpts });
      };

      // 10. Submit with R43 single retry on InvalidEvent{artifact_missing}.
      try {
        const res = await putAndCreate();
        return { created: res.created, goal: res.goal };
      } catch (firstErr) {
        if (isArtifactMissingError(firstErr)) {
          try {
            const retryRes = await putAndCreate();
            return { created: retryRes.created, goal: retryRes.goal };
          } catch (secondErr) {
            if (isArtifactMissingError(secondErr)) {
              throw new GoalServiceError("not_ready");
            }
            mapStoreError(secondErr);
          }
        }
        mapStoreError(firstErr);
      }
    },

    async getGoal(goalId, signal) {
      try {
        return await deps.store.getGoal(goalId, signal);
      } catch (err) {
        mapStoreError(err);
      }
    },

    async getGoalDiagnostics(goalId, signal) {
      try {
        const readDiagnostics = deps.store.getGoalDiagnostics;
        if (typeof readDiagnostics !== "function") throw new GoalServiceError("not_ready");
        return await awaitBounded((opts) => readDiagnostics.call(deps.store, goalId, opts.signal), undefined, signal);
      } catch (err) {
        mapStoreError(err);
      }
    },

    async getGoalEvents(goalId, opts, signal) {
      try {
        const goal = await deps.store.getGoal(goalId, signal);
        if (!goal) return null;
        const events = await deps.store.readEvents(goalId, opts.after, opts.limit, signal);
        const last = events.length === opts.limit ? events[events.length - 1] : undefined;
        const nextAfter = last && typeof last["goal_seq"] === "number" ? last["goal_seq"] : null;
        const rawServerNow =
          typeof deps.store.serverNowMs === "function"
            ? await deps.store.serverNowMs(signal)
            : typeof deps.clock === "function"
              ? deps.clock()
              : undefined;
        const serverNowMs =
          typeof rawServerNow === "number" && Number.isFinite(rawServerNow) && rawServerNow >= 0
            ? Math.floor(rawServerNow)
            : undefined;
        return {
          events,
          next_after: nextAfter,
          ...(serverNowMs !== undefined ? { server_now_ms: serverNowMs } : {}),
        };
      } catch (err) {
        mapStoreError(err);
      }
    },

    async killGoal({ goalId, idempotencyKey, actorRole, requestId, deadlineMs, signal }) {
      assertIdempotencyKeyNoSecret(idempotencyKey, deps.knownSecrets);
      assertWithinDeadline(deadlineMs, signal);
      const kId = computeKillId(tenantId, idempotencyKey);
      const actor = `operator:${actorRole}`;
      try {
        await deps.store.requestKill(goalId, actor, kId, {
          request_id: requestId,
          audit: {
            role: actorRole,
            action: "goal_kill",
            target: goalId,
            request_id: requestId,
            kill_id: kId,
          },
          ...buildDeadlineOpts(deadlineMs, signal),
        });
        return { kill_id: kId };
      } catch (err) {
        if (err && typeof err === "object" && (err as { name?: unknown }).name === "GoalNotFound") {
          try {
            await awaitBounded(
              (opts) =>
                deps.store.recordOperatorAction({
                  role: actorRole,
                  action: "goal_kill_not_found",
                  target: goalId,
                  request_id: requestId,
                  kill_id: kId,
                  ...opts,
                }),
              deadlineMs,
              signal,
            );
          } catch (auditErr) {
            // R25-04 (A2 #3): the unknown-Goal audit row failed to persist. NEVER leak a 404 here (the
            // CLI would delete pending-kill without a durable audit row). Re-throw only a genuine
            // non-not_found GoalServiceError; otherwise fail closed with 503 not_ready carrying kill_id.
            if (auditErr instanceof GoalServiceError && auditErr.code !== "not_found") {
              throw auditErr;
            }
            throw new GoalServiceError("not_ready", undefined, { killId: kId });
          }
          throw new GoalServiceError("not_found");
        }
        mapStoreError(err);
      }
    },

    async killAll({ idempotencyKey, actorRole, requestId, budgetMs, deadlineMs, signal, onRegistered }) {
      assertIdempotencyKeyNoSecret(idempotencyKey, deps.knownSecrets);
      assertWithinDeadline(deadlineMs, signal);
      const kId = computeKillId(tenantId, idempotencyKey);
      const actor = `operator:${actorRole}`;
      let registeredKillId: string | undefined;
      try {
        const res = await deps.store.requestKill("*", actor, kId, {
          request_id: requestId,
          audit: {
            role: actorRole,
            action: "kill_global",
            target: "*",
            request_id: requestId,
            kill_id: kId,
          },
          budget_ms: budgetMs,
          ...buildDeadlineOpts(deadlineMs, signal),
          onRegistered: (id: string, goalIds: readonly string[]) => {
            registeredKillId = id;
            onRegistered?.(id, goalIds);
          },
        });
        return { kill_id: kId, goal_ids: res.goal_ids };
      } catch (err) {
        // R22-03 (A1 #4): durable registration is the boundary — ANY post-registration failure
        // (plain member-processing errors included, not only StoreUnavailable) MUST retain the
        // registered kill_id as 503 not_ready so the operator can resume the SAME stop. Internal
        // error details are never echoed into the response (redacted diagnostics).
        if (registeredKillId !== undefined) {
          throw new GoalServiceError("not_ready", undefined, { killId: registeredKillId });
        }
        mapStoreError(err);
      }
    },
  };
}
