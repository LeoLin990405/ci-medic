// Test-only in-memory host composition harness (R12-01 / A1 C1 / A2 #6).
// Kept strictly under `tests/unit/control/` (NEVER wired via an unregistered env var in `src/main.ts`).
// Reads real `fixtures/<fixture>/cimedic.json` and `fixtures/TRUSTED.lock` (`entries` array) so trusted
// fixture Goals resolve as `origin: "fixture"` (`state: "classify"`, ACTIVE) and records real audit rows.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ulid } from "ulid";
import type { EventReaderPort, TraceSnapshot } from "../../../src/audit/index.js";
import type { AuditEntry, AuditSink, HostWiredPorts, ReadinessChecks } from "../../../src/control/index.js";
import type {
  ArtifactBlobStorePort,
  CreateGoalInput,
  CreateGoalResult,
  EventDraft,
  EventEnvelopeRecord,
  GoalEventStorePort,
  GoalViewRecord,
  LoadedFixtureInfo,
  StoreAuditRecord,
  TrustedFixtureLoaderPort,
} from "../../../src/orchestration/index.js";
import { genesisHash } from "../../../src/shared-kernel/index.js";
import { sealC1Event } from "../../helpers/c1-kill-envelope.js";

interface StoredGoalRecord {
  goal: GoalViewRecord;
  events: EventEnvelopeRecord[];
  lastHash: string;
  externalRef: string;
  requestHash: string;
  active: boolean;
}

export interface InMemoryTestHostPorts extends HostWiredPorts {
  readonly storeIdentity: string;
  readonly instanceId: string;
  readonly auditRecords: Array<StoreAuditRecord | AuditEntry>;
  readonly getGoalRecord: (goalId: string) => { readonly goal: GoalViewRecord; readonly events: readonly EventEnvelopeRecord[] } | null;
  readonly getAllGoalIds: () => string[];
  readonly setReadDelayMs: (ms: number) => void;
}

class GoalNotFoundError extends Error {
  constructor(goalId: string) {
    super(`goal not found: ${goalId}`);
    this.name = "GoalNotFound";
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolveFn) => setTimeout(resolveFn, ms));
}

function buildRealFixtureLoader(repoRoot: string, fixturesRoot: string): TrustedFixtureLoaderPort {
  const canonicalRepo = existsSync(repoRoot) ? realpathSync(repoRoot) : resolve(repoRoot);
  const resolvedFixtures = resolve(canonicalRepo, fixturesRoot);
  const canonicalFixtures = existsSync(resolvedFixtures) ? realpathSync(resolvedFixtures) : resolvedFixtures;

  return {
    loadForTarget(fixtureName: string): LoadedFixtureInfo | null {
      const lockPath = join(canonicalFixtures, "TRUSTED.lock");
      const fixtureDir = join(canonicalFixtures, fixtureName);
      const manifestPath = join(fixtureDir, "cimedic.json");
      if (!existsSync(lockPath) || !existsSync(manifestPath)) return null;
      try {
        const lockRaw = JSON.parse(readFileSync(lockPath, "utf8")) as {
          entries?: Array<{
            name?: string;
            manifest_sha256?: string;
            scenarios?: Array<{ id?: string; base_commit?: string; base_tree?: string; trusted_trees?: string[] }>;
          }>;
        };
        const entry = lockRaw.entries?.find((e) => e.name === fixtureName);
        if (!entry) return null;
        const manifestBytes = readFileSync(manifestPath, "utf8");
        const manifestObj = JSON.parse(manifestBytes) as {
          scenarios?: Array<{ script?: unknown; mock?: unknown }>;
        };
        const mSt = lstatSync(manifestPath);
        const refs: Record<string, { path: string; realpath: string; isSymlink: boolean; isFile: boolean; text?: string }> = {};
        const addRef = (rel: string, includeText: boolean): void => {
          const abs = join(fixtureDir, rel);
          if (!existsSync(abs)) return;
          const st = lstatSync(abs);
          refs[rel] = {
            path: abs,
            realpath: realpathSync(abs),
            isSymlink: st.isSymbolicLink(),
            isFile: st.isFile(),
            ...(includeText && st.isFile() ? { text: readFileSync(abs, "utf8") } : {}),
          };
        };

        for (const sc of manifestObj.scenarios ?? []) {
          if (typeof sc.script === "string" && sc.script.length > 0) {
            addRef(sc.script, false);
          }
          if (typeof sc.mock === "string" && sc.mock.length > 0) {
            addRef(sc.mock, true);
            const mockRef = refs[sc.mock];
            if (mockRef?.text) {
              try {
                const parsedMock = JSON.parse(mockRef.text) as { patch?: unknown };
                if (typeof parsedMock.patch === "string" && parsedMock.patch.length > 0) {
                  addRef(parsedMock.patch, false);
                }
              } catch {
                // ignore
              }
            }
          }
        }

        return {
          manifestBytes,
          lockEntry: entry,
          fsFacts: {
            repoRoot: canonicalRepo,
            fixturesRoot: canonicalFixtures,
            fixturesRootConfigured: fixturesRoot,
            manifest: {
              path: manifestPath,
              realpath: realpathSync(manifestPath),
              isSymlink: mSt.isSymbolicLink(),
              isFile: mSt.isFile(),
              text: manifestBytes,
            },
            refs,
          },
        };
      } catch {
        return null;
      }
    },
  };
}

export function createInMemoryTestHostPorts(opts: {
  readonly repoRoot: string;
  readonly dataDir: string;
  readonly fixturesRoot?: string;
  readonly readDelayMs?: number;
  readonly storeIdentity?: string;
  readonly instanceId?: string;
  readonly clockMs?: () => number;
}): InMemoryTestHostPorts {
  let readDelayMs = opts.readDelayMs ?? 0;
  const storeIdentity = opts.storeIdentity ?? `memstore:${ulid()}`;
  const instanceId = opts.instanceId ?? `inst_${ulid()}`;
  const clockMs = opts.clockMs ?? (() => Date.now());
  const blobDir = resolve(opts.dataDir, "blobs");
  mkdirSync(blobDir, { recursive: true, mode: 0o700 });

  const goalsById = new Map<string, StoredGoalRecord>();
  const goalIdByRef = new Map<string, string>();
  const globalKills = new Map<string, string[]>();
  const blobs = new Map<string, string>();
  const auditRecords: Array<StoreAuditRecord | AuditEntry> = [];

  function appendEvent(rec: StoredGoalRecord, draft: EventDraft): EventEnvelopeRecord {
    const goalId = String(rec.goal["id"]);
    const seq = rec.events.length + 1;
    const nowIso = new Date(clockMs()).toISOString();
    const payloadTask =
      draft.payload && typeof draft.payload === "object" && !Array.isArray(draft.payload)
        ? (draft.payload as Record<string, unknown>)["task_id"]
        : undefined;
    const sealed = sealC1Event({
      tenant_id: "tenant",
      goal_id: goalId,
      goal_seq: seq,
      id: `e_${ulid()}`,
      ts: nowIso,
      task_id: typeof payloadTask === "string" ? payloadTask : null,
      causation_id: draft.causation_id,
      type: draft.type,
      v: draft.v,
      actor: draft.actor,
      payload: draft.payload,
      idem_key: draft.idem_key,
      prev_hash: rec.lastHash,
    }) as EventEnvelopeRecord;
    rec.events.push(sealed);
    rec.lastHash = String(sealed["hash"]);
    rec.goal["last_seq"] = seq;
    rec.goal["updated_at"] = nowIso;
    return sealed;
  }

  function applyKillToRecord(
    rec: StoredGoalRecord,
    actor: string,
    killId: string,
    requestId: string,
    scope: "goal" | "global",
  ): void {
    const alreadyKilled = rec.events.some((e) => e["idem_key"] === `kill:${killId}`);
    if (alreadyKilled) return;
    const previousId = rec.events.length > 0 ? rec.events[rec.events.length - 1]?.["id"] : null;
    const killEv = appendEvent(rec, {
      type: "operator.kill",
      v: 1,
      actor,
      causation_id: typeof previousId === "string" ? previousId : null,
      idem_key: `kill:${killId}`,
      payload: {
        scope,
        kill_id: killId,
        request_id: requestId,
      },
    });
    rec.goal["kill_requested"] = true;
    if (rec.active) {
      appendEvent(rec, {
        type: "goal.stopped",
        v: 1,
        actor: "host",
        causation_id: String(killEv["id"]),
        idem_key: `stop:${killId}`,
        payload: { reason: "kill_switch", summary: "killed", side_effects: [] },
      });
      rec.goal["state"] = "stopped";
      rec.goal["stop_reason"] = "kill_switch";
      rec.active = false;
    }
  }

  const store: GoalEventStorePort = {
    async findGoalByExternalRef(_source, externalRef) {
      const existingId = goalIdByRef.get(externalRef);
      if (!existingId) return null;
      const rec = goalsById.get(existingId);
      if (!rec) return null;
      return { goal: { ...rec.goal }, request_hash: rec.requestHash };
    },

    async countActiveGoals() {
      let count = 0;
      for (const rec of goalsById.values()) {
        if (rec.active) count += 1;
      }
      return count;
    },

    async createGoal(input: CreateGoalInput): Promise<CreateGoalResult> {
      const payload = input.draft.payload;
      const externalRef = String(payload["external_ref"] ?? "");
      const reqHash = String(payload["request_hash"] ?? "");
      const existingId = externalRef ? goalIdByRef.get(externalRef) : undefined;
      if (existingId) {
        const rec = goalsById.get(existingId)!;
        auditRecords.push({ ...input.audit, target: existingId });
        return { created: false, goal: { ...rec.goal }, events: [...rec.events] };
      }

      const goalId = `g_${ulid()}`;
      const nowIso = new Date(clockMs()).toISOString();
      const target = (payload["target"] ?? {}) as Record<string, unknown>;
      const budget = (payload["budget"] ?? {
        max_tokens: 300_000,
        max_agent_turns: 16,
        max_worker_runs: 6,
        max_wall_clock_s: 1_800,
      }) as Record<string, unknown>;

      const goalView: GoalViewRecord = {
        id: goalId,
        state: input.stopped_draft ? "stopped" : "classify",
        outcome: null,
        stop_reason: input.stopped_draft
          ? String(input.stopped_draft.payload["reason"] ?? "sandbox_unavailable")
          : null,
        size: null,
        last_seq: 0,
        kill_requested: false,
        projection_source: "normal",
        created_at: nowIso,
        updated_at: nowIso,
        target,
        budget,
        spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
      };
      const rec: StoredGoalRecord = {
        goal: goalView,
        events: [],
        lastHash: genesisHash(goalId),
        externalRef,
        requestHash: reqHash,
        active: !input.stopped_draft,
      };
      appendEvent(rec, input.draft);
      if (input.stopped_draft) {
        appendEvent(rec, input.stopped_draft);
      }
      goalsById.set(goalId, rec);
      if (externalRef) goalIdByRef.set(externalRef, goalId);
      auditRecords.push({ ...input.audit, target: goalId });
      return { created: true, goal: { ...rec.goal }, events: [...rec.events] };
    },

    async getGoal(goalId: string) {
      if (readDelayMs > 0) await sleepMs(readDelayMs);
      const rec = goalsById.get(goalId);
      return rec ? { ...rec.goal } : null;
    },

    async readEvents(goalId: string, afterSeq: number, limit: number) {
      if (readDelayMs > 0) await sleepMs(readDelayMs);
      const rec = goalsById.get(goalId);
      if (!rec) return [];
      return rec.events.filter((e) => Number(e["goal_seq"]) > afterSeq).slice(0, limit);
    },

    serverNowMs() {
      return clockMs();
    },

    async requestKill(target, actor, killId, killOpts) {
      if (target === "*") {
        let members = globalKills.get(killId);
        if (!members) {
          members = [];
          for (const [id, rec] of goalsById.entries()) {
            if (rec.active) members.push(id);
          }
          globalKills.set(killId, members);
        }
        killOpts.onRegistered?.(killId, members);
        for (const id of members) {
          const rec = goalsById.get(id);
          if (rec) applyKillToRecord(rec, actor, killId, killOpts.request_id, "global");
        }
        auditRecords.push({
          role: actor.startsWith("operator:") ? actor.slice("operator:".length) : actor,
          action: "kill_all",
          target: "*",
          request_id: killOpts.request_id,
          detail: { kill_id: killId, goal_ids: [...members] },
        });
        return { goal_ids: [...members] };
      }
      const rec = goalsById.get(target);
      if (!rec) {
        throw new GoalNotFoundError(target);
      }
      applyKillToRecord(rec, actor, killId, killOpts.request_id, "goal");
      auditRecords.push({
        role: actor.startsWith("operator:") ? actor.slice("operator:".length) : actor,
        action: "kill_goal",
        target,
        request_id: killOpts.request_id,
        detail: { kill_id: killId },
      });
      return { goal_ids: [target] };
    },

    async resumeKill(killId: string) {
      return { goal_ids: [...(globalKills.get(killId) ?? [])] };
    },

    async recordOperatorAction(entry: StoreAuditRecord) {
      auditRecords.push(entry);
    },
  };

  const artifactStore: ArtifactBlobStorePort = {
    async putBlob(bytes) {
      const buf = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : Buffer.from(bytes);
      const sha256 = (
        createHash("sha256") as unknown as { update(data: Uint8Array): { digest(encoding: "hex"): string } }
      )
        .update(buf)
        .digest("hex");
      const text = buf.toString("utf8");
      blobs.set(sha256, text);
      writeFileSync(join(blobDir, sha256), buf, { mode: 0o600 });
      return { sha256, bytes: buf.length };
    },
    async getArtifact(_goalId, sha256) {
      return blobs.get(sha256) ?? null;
    },
  };

  const fixtureLoader = buildRealFixtureLoader(opts.repoRoot, opts.fixturesRoot ?? "./fixtures");

  const eventReader: EventReaderPort = {
    async getGoal(goalId) {
      if (readDelayMs > 0) await sleepMs(readDelayMs);
      return goalsById.has(goalId) ? { id: goalId } : null;
    },
    async readSnapshot(goalId): Promise<TraceSnapshot | null> {
      const rec = goalsById.get(goalId);
      if (!rec) return null;
      return {
        events: [...rec.events],
        head: { last_seq: rec.events.length, last_hash: rec.lastHash },
      };
    },
    async recordOperatorAction(entry) {
      auditRecords.push(entry as StoreAuditRecord);
    },
  };

  const auditSink: AuditSink = {
    async recordOperatorAction(entry: AuditEntry) {
      auditRecords.push(entry);
    },
  };

  const readiness: ReadinessChecks = {
    db: async () => true,
    migrations: async () => true,
    events_append_only: async () => true,
    agent_runtime: async () => true,
    flags_preconditions: async () => true,
    sandbox: async () => true,
    sandbox_topology: async () => true,
    scheduler: async () => true,
  };

  return {
    storeIdentity,
    instanceId,
    store,
    artifactStore,
    fixtureLoader,
    eventReader,
    auditSink,
    readiness,
    auditRecords,
    getGoalRecord: (goalId) => {
      const rec = goalsById.get(goalId);
      return rec ? { goal: { ...rec.goal }, events: [...rec.events] } : null;
    },
    getAllGoalIds: () => [...goalsById.keys()],
    setReadDelayMs: (ms: number) => {
      readDelayMs = ms;
    },
  };
}
