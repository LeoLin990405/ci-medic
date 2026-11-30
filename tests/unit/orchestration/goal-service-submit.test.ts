// D3 unit tests: GoalService.submit and query (C7-API-04, 05, 08, 12).
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createGoalService, requiredSandbox } from "../../../src/orchestration/index.js";
import type {
  ArtifactBlobStorePort,
  CreateGoalInput,
  GoalEventStorePort,
  GoalViewRecord,
  TrustedFixtureLoaderPort,
} from "../../../src/orchestration/ports/goal-service-ports.js";

const TA = "admin-secret-0123456789abcdef01234567890";
const ANTHROPIC_SYNTH = "sk-ant-api03-0123456789abcdef0123456789abcdef";
const BASE_COMMIT = "1111111111111111111111111111111111111111";

const DEFAULT_FLAGS = {
  "worker.real": false,
  "sandbox.container": false,
  "review.llm": false,
  "trigger.github": false,
  "workflow.large": false,
  "telemetry.otlp": false,
} as const;

function makeTrustedFixture(fixture = "shop", scenario = "off-by-one") {
  const manifest = {
    name: fixture,
    allowed_scope: ["src/**"],
    acceptance: { command_id: "test", argv: ["node", "--test"], report: "tap" },
    scenarios: [
      {
        id: scenario,
        prd_scenario: "PRD-S1",
        base_commit: BASE_COMMIT,
        description: "off by one",
        flags: { ...DEFAULT_FLAGS },
        script: "scenarios/off-by-one/script.json",
        mock: "scenarios/off-by-one/mock.json",
        expected: { state: "finished", outcome: "fixed", stop_reason: null },
      },
    ],
  };
  const manifestBytes = JSON.stringify(manifest);
  const manifestSha = createHash("sha256").update(manifestBytes).digest("hex");
  const loader: TrustedFixtureLoaderPort = {
    loadForTarget(name) {
      if (name !== fixture) return null;
      return {
        manifestBytes,
        lockEntry: { manifest_sha256: manifestSha, scenarios: [{ id: scenario, base_commit: BASE_COMMIT }] },
        fsFacts: {
          repoRoot: "/repo",
          fixturesRoot: "/repo/fixtures",
          manifest: { realpath: `/repo/fixtures/${fixture}/cimedic.json`, isSymlink: false, isFile: true },
          refs: [
            { path: "scenarios/off-by-one/script.json", realpath: `/repo/fixtures/${fixture}/scenarios/off-by-one/script.json`, isSymlink: false, isFile: true },
            { path: "scenarios/off-by-one/mock.json", realpath: `/repo/fixtures/${fixture}/scenarios/off-by-one/mock.json`, isSymlink: false, isFile: true, text: JSON.stringify({ mode: "noop" }) },
          ],
        },
      };
    },
  };
  return { manifestBytes, manifestSha, loader };
}

function validBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    objective: `Fix shop/off-by-one: 3 failing tests (${TA})`,
    target: {
      kind: "local-fixture",
      fixture: "shop",
      scenario: "off-by-one",
      base_commit: BASE_COMMIT,
      allowed_scope: ["src/**"],
    },
    acceptance: { command_id: "test" },
    evidence_inline: [{ kind: "ci_log", content: `fail with key ${ANTHROPIC_SYNTH}` }],
    trigger: "local-ci",
    ...overrides,
  };
}

function makeInMemoryStores() {
  const blobs = new Map<string, string>();
  const goalsById = new Map<string, GoalViewRecord>();
  const goalsByRef = new Map<string, { goal: GoalViewRecord; request_hash: string }>();
  const eventsByGoal = new Map<string, Record<string, unknown>[]>();
  const artifactRefs = new Map<string, Set<string>>();
  const auditRows: Array<Record<string, unknown>> = [];
  let seqCounter = 0;

  const artifactStore: ArtifactBlobStorePort = {
    async putBlob(bytes) {
      const text = typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8");
      const sha256 = createHash("sha256").update(text).digest("hex");
      blobs.set(sha256, text);
      return { sha256, bytes: Buffer.byteLength(text, "utf8") };
    },
    async getArtifact(goalId, sha256) {
      if (!artifactRefs.get(goalId)?.has(sha256)) return null;
      return blobs.get(sha256) ?? null;
    },
  };

  const eventStore: GoalEventStorePort = {
    async findGoalByExternalRef(_source, externalRef) {
      return goalsByRef.get(externalRef) ?? null;
    },
    async countActiveGoals() {
      let n = 0;
      for (const g of goalsById.values()) {
        if (g.state !== "finished" && g.state !== "stopped") n += 1;
      }
      return n;
    },
    async createGoal(input: CreateGoalInput, opts: { max_active: number }) {
      const ref = String(input.draft.payload["external_ref"]);
      const reqHash = String(input.draft.payload["request_hash"]);
      const existing = goalsByRef.get(ref);
      if (existing) {
        if (existing.request_hash !== reqHash) {
          const err = new Error("idempotency conflict") as Error & { name: string };
          err.name = "IdempotencyConflict";
          throw err;
        }
        if (input.audit) {
          auditRows.push({ ...input.audit, action: "goal_submit_replay", target: existing.goal.id });
        }
        return { created: false, goal: existing.goal, events: eventsByGoal.get(existing.goal.id) ?? [] };
      }

      const active = await this.countActiveGoals();
      if (active >= opts.max_active) {
        const err = new Error("too many active goals") as Error & { name: string };
        err.name = "TooManyActiveGoals";
        throw err;
      }

      for (const art of input.artifacts) {
        if (!blobs.has(art.sha256)) {
          const err = new Error("artifact missing") as Error & { name: string; code: string };
          err.name = "InvalidEvent";
          err.code = "artifact_missing";
          throw err;
        }
      }

      seqCounter += 1;
      const goalId = `g_01JD00000000000000000000${String(seqCounter).padStart(2, "0")}`;
      const stopped = Boolean(input.stopped_draft);
      const now = "2026-11-28T00:00:00.000Z";
      const goal: GoalViewRecord = {
        id: goalId,
        tenant_id: "default",
        source: "api",
        external_ref: ref,
        related_goal_id: null,
        objective: String(input.draft.payload["objective"]),
        target: input.draft.payload["target"] as Record<string, unknown>,
        size: null,
        state: stopped ? "stopped" : "classify",
        outcome: null,
        stop_reason: stopped ? String(input.stopped_draft?.payload["reason"]) : null,
        budget: input.draft.payload["budget"] as Record<string, unknown>,
        spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
        last_seq: stopped ? 2 : 1,
        kill_requested: false,
        projection_source: "normal",
        created_at: now,
        updated_at: now,
      };
      const ev1: Record<string, unknown> = {
        goal_id: goalId,
        goal_seq: 1,
        type: "goal.received",
        actor: input.draft.actor,
        causation_id: null,
        payload: input.draft.payload,
      };
      const evs = [ev1];
      if (input.stopped_draft) {
        evs.push({
          goal_id: goalId,
          goal_seq: 2,
          type: "goal.stopped",
          actor: input.stopped_draft.actor,
          causation_id: "e_01JD0000000000000000000001",
          payload: input.stopped_draft.payload,
        });
      }
      goalsById.set(goalId, goal);
      goalsByRef.set(ref, { goal, request_hash: reqHash });
      eventsByGoal.set(goalId, evs);
      artifactRefs.set(goalId, new Set(input.artifacts.map((a) => a.sha256)));
      if (input.audit) {
        auditRows.push({ ...input.audit, target: goalId });
      }
      return { created: true, goal, events: evs };
    },
    async getGoal(goalId) {
      return goalsById.get(goalId) ?? null;
    },
    async readEvents(goalId, afterSeq, limit) {
      const list = eventsByGoal.get(goalId) ?? [];
      return list.filter((e) => Number(e["goal_seq"]) > afterSeq).slice(0, limit);
    },
    async requestKill() {
      return { goal_ids: [] };
    },
    async resumeKill() {
      return { goal_ids: [] };
    },
    async recordOperatorAction(entry) {
      auditRows.push(entry as unknown as Record<string, unknown>);
    },
  };

  return { blobs, goalsById, eventsByGoal, artifactRefs, auditRows, artifactStore, eventStore };
}

describe("D3 GoalService submit & query", () => {
  it("C7-API-04a: creates trusted fixture goal with redacted objective and evidence, server-computed hashes, and worktree sandbox", async () => {
    const { loader, manifestSha } = makeTrustedFixture();
    const { artifactStore, eventStore, eventsByGoal } = makeInMemoryStores();
    const svc = createGoalService({
      store: eventStore,
      artifactStore,
      fixtureLoader: loader,
      flags: { ...DEFAULT_FLAGS },
      knownSecrets: [TA],
      maxActiveGoals: 5,
      nodeEnv: "test",
      limitsDefaults: { guard_output_bytes_max: 4_194_304 },
    });

    const res = await svc.submitGoal({
      idempotencyKey: "k-00000001",
      rawBody: validBody(),
      actorRole: "operator",
      requestId: "r_01JD0000000000000000000001",
    });
    expect(res.created).toBe(true);
    expect(res.goal["state"]).toBe("classify");

    const evs = eventsByGoal.get(String(res.goal["id"])) ?? [];
    expect(evs.length).toBe(1);
    const payload = evs[0]?.["payload"] as Record<string, unknown>;
    expect(payload["source"]).toBe("api");
    expect(payload["external_ref"]).toBe("k-00000001");
    expect(payload["sandbox_kind"]).toBe("worktree");
    expect(payload["objective"]).toContain("[REDACTED:known_secret]");
    expect(payload["objective"]).not.toContain(TA);

    const target = payload["target"] as Record<string, unknown>;
    expect(target["origin"]).toBe("fixture");
    expect(target["manifest_sha256"]).toBe(manifestSha);

    const acceptance = payload["acceptance"] as Record<string, unknown>;
    expect(acceptance["argv_sha256"]).toMatch(/^[0-9a-f]{64}$/);

    const evidence = payload["evidence"] as string[];
    expect(evidence.length).toBe(1);
    const sha = evidence[0]?.replace("artifact:", "") ?? "";
    const content = await artifactStore.getArtifact(String(res.goal["id"]), sha);
    expect(content).toContain("[REDACTED:anthropic_key]");
    expect(content).not.toContain(ANTHROPIC_SYNTH);
  });

  it("C7-API-04b: rejects invalid submissions before any blob write", async () => {
    const { loader } = makeTrustedFixture();
    const { artifactStore, eventStore, blobs } = makeInMemoryStores();
    const svc = createGoalService({
      store: eventStore,
      artifactStore,
      fixtureLoader: loader,
      flags: { ...DEFAULT_FLAGS },
      knownSecrets: [TA],
      maxActiveGoals: 5,
      nodeEnv: "test",
      limitsDefaults: { guard_output_bytes_max: 4_194_304 },
    });

    const badCases: Array<[string, Record<string, unknown>]> = [
      ["empty scope", validBody({ target: { kind: "local-fixture", fixture: "shop", scenario: "off-by-one", base_commit: BASE_COMMIT, allowed_scope: [] } })],
      ["budget above default", validBody({ budget: { max_worker_runs: 100 } })],
      ["short commit", validBody({ target: { kind: "local-fixture", fixture: "shop", scenario: "off-by-one", base_commit: "a".repeat(39), allowed_scope: ["src/**"] } })],
      ["client origin", validBody({ target: { kind: "local-fixture", origin: "fixture", fixture: "shop", scenario: "off-by-one", base_commit: BASE_COMMIT, allowed_scope: ["src/**"] } })],
      ["limits_override in body", validBody({ limits_override: { guard_silent_s: 5 } })],
      ["secret in structural field", validBody({ target: { kind: "local-fixture", fixture: "shop", scenario: "off-by-one", base_commit: BASE_COMMIT, allowed_scope: [`src/${TA}`] } })],
    ];

    for (const [label, body] of badCases) {
      await expect(
        svc.submitGoal({
          idempotencyKey: "k-bad-0001",
          rawBody: body,
          actorRole: "operator",
          requestId: "r_01JD0000000000000000000002",
        }),
        label,
      ).rejects.toMatchObject({ code: "bad_input" });
    }
    expect(blobs.size).toBe(0);

    // worker_output rejected when worker.real is true
    const svcReal = createGoalService({
      store: eventStore,
      artifactStore,
      fixtureLoader: loader,
      flags: { ...DEFAULT_FLAGS, "worker.real": true, "sandbox.container": true },
      knownSecrets: [TA],
      maxActiveGoals: 5,
      nodeEnv: "test",
      limitsDefaults: { guard_output_bytes_max: 4_194_304 },
    });
    await expect(
      svcReal.submitGoal({
        idempotencyKey: "k-bad-wout",
        rawBody: validBody({
          evidence_inline: [
            { kind: "ci_log", content: "fail" },
            { kind: "worker_output", content: "out" },
          ],
        }),
        actorRole: "operator",
        requestId: "r_01JD0000000000000000000003",
      }),
    ).rejects.toMatchObject({ code: "bad_input" });
    expect(blobs.size).toBe(0);
  });

  it("C7-API-05a: handles replay (200 even at capacity) and conflict (409)", async () => {
    const { loader } = makeTrustedFixture();
    const { artifactStore, eventStore } = makeInMemoryStores();
    const svc = createGoalService({
      store: eventStore,
      artifactStore,
      fixtureLoader: loader,
      flags: { ...DEFAULT_FLAGS },
      knownSecrets: [TA],
      maxActiveGoals: 1,
      nodeEnv: "test",
      limitsDefaults: { guard_output_bytes_max: 4_194_304 },
    });

    const body = validBody();
    const first = await svc.submitGoal({
      idempotencyKey: "k-00000002",
      rawBody: body,
      actorRole: "operator",
      requestId: "r_01JD0000000000000000000010",
    });
    expect(first.created).toBe(true);

    // Replay while at capacity (maxActiveGoals=1) -> 200 replay, NOT 429
    const replay = await svc.submitGoal({
      idempotencyKey: "k-00000002",
      rawBody: body,
      actorRole: "operator",
      requestId: "r_01JD0000000000000000000011",
    });
    expect(replay.created).toBe(false);
    expect(replay.goal["id"]).toBe(first.goal["id"]);

    // Same key with different body -> 409 idempotency_conflict
    await expect(
      svc.submitGoal({
        idempotencyKey: "k-00000002",
        rawBody: validBody({ objective: "Different objective" }),
        actorRole: "operator",
        requestId: "r_01JD0000000000000000000012",
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });
  });

  it("C7-API-08a: paginates events exactly once including full-last boundary", async () => {
    const { loader } = makeTrustedFixture();
    const { artifactStore, eventStore, goalsById, eventsByGoal } = makeInMemoryStores();
    const goalId = "g_01JD0000000000000000000099";
    goalsById.set(goalId, { id: goalId, state: "finished" });
    eventsByGoal.set(
      goalId,
      Array.from({ length: 200 }, (_, i) => ({ goal_id: goalId, goal_seq: i + 1, type: "worker.output" })),
    );

    const svc = createGoalService({
      store: eventStore,
      artifactStore,
      fixtureLoader: loader,
      flags: { ...DEFAULT_FLAGS },
      knownSecrets: [],
      maxActiveGoals: 5,
      nodeEnv: "test",
      limitsDefaults: { guard_output_bytes_max: 4_194_304 },
    });

    const p1 = await svc.getGoalEvents(goalId, { after: 0, limit: 100 });
    expect(p1?.events.length).toBe(100);
    expect(p1?.next_after).toBe(100);

    const p2 = await svc.getGoalEvents(goalId, { after: 100, limit: 100 });
    expect(p2?.events.length).toBe(100);
    expect(p2?.next_after).toBe(200);

    const p3 = await svc.getGoalEvents(goalId, { after: 200, limit: 100 });
    expect(p3?.events.length).toBe(0);
    expect(p3?.next_after).toBeNull();

    expect(await svc.getGoalEvents("g_01JD0000000000000000000088", { after: 0, limit: 100 })).toBeNull();
  });

  it("C7-API-12a: container flag stops trusted fixture with C1-valid dual events; external target argv_sha256:null is honestly gated on Q-C7-D-19", async () => {
    expect(requiredSandbox({ origin: "fixture" }, DEFAULT_FLAGS)).toBe("worktree");
    expect(requiredSandbox({ origin: "external" }, DEFAULT_FLAGS)).toBe("container");
    expect(requiredSandbox({ origin: "fixture" }, { ...DEFAULT_FLAGS, "sandbox.container": true })).toBe("container");

    const { loader } = makeTrustedFixture();
    const { artifactStore, eventStore, eventsByGoal } = makeInMemoryStores();

    // 1. Trusted fixture with sandbox.container=true produces C1-v6.0-valid goal.received + goal.stopped
    const containerSvc = createGoalService({
      store: eventStore,
      artifactStore,
      fixtureLoader: loader,
      flags: { ...DEFAULT_FLAGS, "sandbox.container": true },
      knownSecrets: [],
      maxActiveGoals: 5,
      nodeEnv: "test",
      limitsDefaults: { guard_output_bytes_max: 4_194_304 },
    });
    const contRes = await containerSvc.submitGoal({
      idempotencyKey: "k-cont-0001",
      rawBody: validBody(),
      actorRole: "operator",
      requestId: "r_01JD0000000000000000000020",
    });
    expect(contRes.created).toBe(true);
    expect(contRes.goal["state"]).toBe("stopped");
    expect(contRes.goal["stop_reason"]).toBe("sandbox_unavailable");

    const evs = eventsByGoal.get(String(contRes.goal["id"])) ?? [];
    expect(evs.map((e) => e["type"])).toEqual(["goal.received", "goal.stopped"]);
    const recPayload = evs[0]?.["payload"] as Record<string, unknown>;
    expect(recPayload["sandbox_kind"]).toBe("container");
    expect((recPayload["acceptance"] as Record<string, unknown>)["argv_sha256"]).toMatch(/^[0-9a-f]{64}$/);
    expect((evs[1]?.["payload"] as Record<string, unknown>)["reason"]).toBe("sandbox_unavailable");
    expect((evs[1]?.["payload"] as Record<string, unknown>)["side_effects"]).toEqual([]);

    // Replay returns 200 and still 2 events
    const replay = await containerSvc.submitGoal({
      idempotencyKey: "k-cont-0001",
      rawBody: validBody(),
      actorRole: "operator",
      requestId: "r_01JD0000000000000000000021",
    });
    expect(replay.created).toBe(false);
    expect(eventsByGoal.get(String(contRes.goal["id"]))?.length).toBe(2);

    // 2. External target (argv_sha256: null) is unlocked by C1 ad6b657 -> emits C1-valid goal.received + goal.stopped
    const svc = createGoalService({
      store: eventStore,
      artifactStore,
      fixtureLoader: loader,
      flags: { ...DEFAULT_FLAGS },
      knownSecrets: [],
      maxActiveGoals: 5,
      nodeEnv: "test",
      limitsDefaults: { guard_output_bytes_max: 4_194_304 },
    });
    const extRes = await svc.submitGoal({
      idempotencyKey: "k-ext-0001",
      rawBody: validBody({
        target: {
          kind: "local-fixture",
          fixture: "unknown-repo",
          scenario: "s1",
          base_commit: BASE_COMMIT,
          allowed_scope: ["src/**"],
        },
      }),
      actorRole: "operator",
      requestId: "r_01JD0000000000000000000022",
    });
    expect(extRes.created).toBe(true);
    expect(extRes.goal["state"]).toBe("stopped");
    expect(extRes.goal["stop_reason"]).toBe("sandbox_unavailable");
    const extEvs = eventsByGoal.get(String(extRes.goal["id"])) ?? [];
    expect(extEvs.map((e) => e["type"])).toEqual(["goal.received", "goal.stopped"]);
    expect(((extEvs[0]?.["payload"] as Record<string, unknown>)["acceptance"] as Record<string, unknown>)["argv_sha256"]).toBeNull();
  });
});
