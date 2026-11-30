import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ArtifactCorruptError,
  ContextBuilder,
  StoreUnavailableError,
  createStoreGoalView,
  createStoreTurnIndex,
  executeReadOnlyTool,
  type ArtifactStorePort,
  type EventEnvelope,
  type EventStorePort,
  type Logger,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const GOAL_B = "g_01ARZ3NDEKTSV4RRFFQ69G5FAW";
const GOAL_C = "g_01ARZ3NDEKTSV4RRFFQ69G5FAX";
const TASK_A = "t_01ARZ3NDEKTSV4RRFFQ69G5FA1";
const TASK_B = "t_01ARZ3NDEKTSV4RRFFQ69G5FB2";
const EV_A1 = "e_01ARZ3NDEKTSV4RRFFQ69G5FE1";
const EV_A2 = "e_01ARZ3NDEKTSV4RRFFQ69G5FE2";
const EV_A3 = "e_01ARZ3NDEKTSV4RRFFQ69G5FE3";
const EV_A4 = "e_01ARZ3NDEKTSV4RRFFQ69G5FE4";
const EV_A5 = "e_01ARZ3NDEKTSV4RRFFQ69G5FE5";
const EV_B1 = "e_01ARZ3NDEKTSV4RRFFQ69G5FB1";
const EV_C1 = "e_01ARZ3NDEKTSV4RRFFQ69G5FC1";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FT1";
const TURN_2 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FT2";
const TURN_3 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FT3";
// R54-02: createStoreGoalView binds sha256 to the verified raw bytes, so fixture pointers
// must be the actual digests of the blob contents they name.
const shaOf = (text: string): string => createHash("sha256").update(text).digest("hex");
const SHA_SHARED = shaOf("shared line 1\nshared line 2");
const SHA_B_ONLY = shaOf("secret from B");
const SHA_C_ONLY = shaOf("secret from C");
const SHA_MISSING = "d".repeat(64);
const SHA_CORRUPT = "e".repeat(64);
const SHA_WORKER = shaOf("worker stdout line");

function makeLogger(): Logger {
  const logger: Logger = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    child() {
      return logger;
    },
    flush: async () => {},
  };
  return logger;
}

function makeInMemoryStores(opts: {
  events: EventEnvelope[];
  blobs: Record<string, string | Error | null>;
  closed?: boolean;
  hangQuery?: boolean;
}): { events: EventStorePort; artifacts: ArtifactStorePort } {
  const events: EventStorePort = {
    async listByGoal(tenant_id, goal_id, callOpts) {
      if (opts.closed) throw new Error("ECONNCLOSED /var/run/postgresql/.s.PGSQL.5432");
      if (opts.hangQuery) {
        await new Promise<void>((_resolve, reject) => {
          callOpts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      return opts.events
        .filter((e) => e.tenant_id === tenant_id && e.goal_id === goal_id)
        .sort((a, b) => a.goal_seq - b.goal_seq);
    },
  };

  const artifacts: ArtifactStorePort = {
    async getArtifact(goal_id, sha256) {
      if (opts.closed) throw new Error("storage closed /data/artifacts");
      const key = `${goal_id}::${sha256}`;
      const val = opts.blobs[key];
      if (val instanceof Error) throw val;
      return val ?? null;
    },
  };

  return { events, artifacts };
}

function seedEvents(): EventEnvelope[] {
  return [
    {
      event_id: EV_A1,
      tenant_id: "default",
      goal_id: GOAL_A,
      goal_seq: 1,
      ts: "2026-11-27T00:00:00.000Z",
      type: "goal.received",
      v: 1,
      actor: "trigger",
      prev_hash: "0".repeat(64),
      hash: "1".repeat(64),
      payload: {
        objective: `MARK_A_OBJ note mentioning artifact:${SHA_B_ONLY} in free text`,
        target: {
          kind: "local-fixture",
          origin: "fixture",
          fixture: "fix-math",
          scenario: "s1",
          allowed_scope: ["src/**"],
        },
        evidence: [`artifact:${SHA_SHARED}`, `artifact:${SHA_MISSING}`, `artifact:${SHA_CORRUPT}`],
        budget: { max_tokens: 50000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
      },
    },
    {
      event_id: EV_A2,
      tenant_id: "default",
      goal_id: GOAL_A,
      goal_seq: 2,
      ts: "2026-11-27T00:00:01.000Z",
      type: "agent.turn.started",
      v: 1,
      actor: "host",
      prev_hash: "1".repeat(64),
      hash: "2".repeat(64),
      payload: { turn_id: TURN_1, phase: "classify", attempt: 1 },
    },
    {
      event_id: EV_A3,
      tenant_id: "default",
      goal_id: GOAL_A,
      goal_seq: 3,
      ts: "2026-11-27T00:00:02.000Z",
      type: "agent.turn.started",
      v: 1,
      actor: "host",
      prev_hash: "2".repeat(64),
      hash: "3".repeat(64),
      payload: { turn_id: TURN_2, phase: "classify", attempt: 2 },
    },
    {
      event_id: EV_A4,
      tenant_id: "default",
      goal_id: GOAL_A,
      goal_seq: 4,
      ts: "2026-11-27T00:00:03.000Z",
      type: "task.created",
      v: 1,
      actor: "host",
      task_id: TASK_A,
      prev_hash: "3".repeat(64),
      hash: "4".repeat(64),
      payload: { task_id: TASK_A, role: "worker", step_id: "s1" },
    },
    {
      event_id: EV_A5,
      tenant_id: "default",
      goal_id: GOAL_A,
      goal_seq: 5,
      ts: "2026-11-27T00:00:04.000Z",
      type: "worker.output",
      v: 1,
      actor: "worker:mock",
      task_id: TASK_A,
      prev_hash: "4".repeat(64),
      hash: "5".repeat(64),
      payload: { task_id: TASK_A, artifact: `artifact:${SHA_WORKER}` },
    },
    // Goal B (same tenant)
    {
      event_id: EV_B1,
      tenant_id: "default",
      goal_id: GOAL_B,
      goal_seq: 1,
      ts: "2026-11-27T00:00:00.000Z",
      type: "goal.received",
      v: 1,
      actor: "trigger",
      payload: {
        objective: "MARK_B_OBJ",
        target: { kind: "local-fixture", origin: "fixture", fixture: "other", scenario: "s2", allowed_scope: ["src/**"] },
        evidence: [`artifact:${SHA_SHARED}`, `artifact:${SHA_B_ONLY}`],
        budget: { max_tokens: 50000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
      },
    },
    {
      event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FB9",
      tenant_id: "default",
      goal_id: GOAL_B,
      goal_seq: 2,
      ts: "2026-11-27T00:00:01.000Z",
      type: "task.created",
      v: 1,
      actor: "host",
      task_id: TASK_B,
      payload: { task_id: TASK_B, role: "worker", step_id: "s1" },
    },
    // Goal C (different tenant)
    {
      event_id: EV_C1,
      tenant_id: "tenant-other",
      goal_id: GOAL_C,
      goal_seq: 1,
      ts: "2026-11-27T00:00:00.000Z",
      type: "goal.received",
      v: 1,
      actor: "trigger",
      payload: {
        objective: "MARK_C_OBJ",
        target: { kind: "local-fixture", origin: "fixture", fixture: "c", scenario: "s3", allowed_scope: ["src/**"] },
        evidence: [`artifact:${SHA_C_ONLY}`],
        budget: { max_tokens: 50000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
      },
    },
  ];
}

describe("D7: store-view contract tests (C5-GV-01a/b on in-memory C2 port double; real Postgres HELD for C2 merge)", () => {
  it("enforces tenant/goal isolation, eligible pointers, source priority, shared-sha, event-ptr, missing/corrupt blobs", async () => {
    const { events, artifacts } = makeInMemoryStores({
      events: seedEvents(),
      blobs: {
        [`${GOAL_A}::${SHA_SHARED}`]: "shared line 1\nshared line 2",
        [`${GOAL_B}::${SHA_SHARED}`]: "shared line 1\nshared line 2",
        [`${GOAL_B}::${SHA_B_ONLY}`]: "secret from B",
        [`${GOAL_C}::${SHA_C_ONLY}`]: "secret from C",
        [`${GOAL_A}::${SHA_MISSING}`]: null,
        [`${GOAL_A}::${SHA_CORRUPT}`]: new ArtifactCorruptError(),
        [`${GOAL_A}::${SHA_WORKER}`]: "worker stdout line",
      },
    });

    const goalView = createStoreGoalView({ events, artifacts, tenant_id: "default" });
    const sig = new AbortController().signal;
    const logger = makeLogger();
    const ctx = { goal_id: GOAL_A, goalView, known: [], logger };

    // Shared SHA readable by both A and B
    const sharedA = await goalView.readPointer(GOAL_A, `artifact:${SHA_SHARED}`, sig);
    const sharedB = await goalView.readPointer(GOAL_B, `artifact:${SHA_SHARED}`, sig);
    expect(sharedA).toEqual({
      source: "ci_log",
      lines: ["shared line 1", "shared line 2"],
      tenant_id: "default",
      goal_id: GOAL_A,
      artifact_id: SHA_SHARED,
      sha256: SHA_SHARED,
    });
    expect(sharedB).toEqual({
      source: "ci_log",
      lines: ["shared line 1", "shared line 2"],
      tenant_id: "default",
      goal_id: GOAL_B,
      artifact_id: SHA_SHARED,
      sha256: SHA_SHARED,
    });

    // Worker artifact gets source="worker_output"
    const workerOut = await goalView.readPointer(GOAL_A, `artifact:${SHA_WORKER}`, sig);
    expect(workerOut).toEqual({
      source: "worker_output",
      lines: ["worker stdout line"],
      tenant_id: "default",
      goal_id: GOAL_A,
      artifact_id: SHA_WORKER,
      sha256: SHA_WORKER,
    });

    // Event pointer returns envelope without prev_hash / hash
    const evRes = await executeReadOnlyTool("read_evidence", { pointer: `event:${EV_A4}` }, ctx, sig);
    expect(evRes.ok).toBe(true);
    expect(evRes.content).toContain('source="event"');
    expect(evRes.content).toContain("task.created");
    expect(evRes.content).not.toContain("prev_hash");
    expect(evRes.content).not.toContain('"hash"');

    // Foreign task, foreign artifact (even mentioned in free text!), cross-tenant artifact, missing blob -> not_found
    expect(await executeReadOnlyTool("get_task_result", { task_id: TASK_B }, ctx, sig)).toEqual({
      ok: false,
      content: "not_found",
    });
    expect(await executeReadOnlyTool("read_evidence", { pointer: `artifact:${SHA_B_ONLY}` }, ctx, sig)).toEqual({
      ok: false,
      content: "not_found",
    });
    expect(await executeReadOnlyTool("read_evidence", { pointer: `artifact:${SHA_C_ONLY}` }, ctx, sig)).toEqual({
      ok: false,
      content: "not_found",
    });
    expect(await executeReadOnlyTool("read_evidence", { pointer: `artifact:${SHA_MISSING}` }, ctx, sig)).toEqual({
      ok: false,
      content: "not_found",
    });
    // Corrupt blob -> artifact_corrupt
    expect(await executeReadOnlyTool("read_evidence", { pointer: `artifact:${SHA_CORRUPT}` }, ctx, sig)).toEqual({
      ok: false,
      content: "artifact_corrupt",
    });
  });

  it("computes deterministic TurnIndexReader counts before turn_id and fallback to phase total", async () => {
    const { events } = makeInMemoryStores({ events: seedEvents(), blobs: {} });
    const turnIndex = createStoreTurnIndex({ events, tenant_id: "default" });
    const sig = new AbortController().signal;

    expect(await turnIndex.countTurnsStartedBefore(GOAL_A, "classify", TURN_1, sig)).toBe(0);
    expect(await turnIndex.countTurnsStartedBefore(GOAL_A, "classify", TURN_2, sig)).toBe(1);
    // TURN_3 not yet persisted -> returns total started count in phase (2)
    expect(await turnIndex.countTurnsStartedBefore(GOAL_A, "classify", TURN_3, sig)).toBe(2);
    expect(await turnIndex.targetOf(GOAL_A, sig)).toEqual({
      origin: "fixture",
      fixture: "fix-math",
      scenario: "s1",
    });
  });

  it("translates closed store errors to sanitized StoreUnavailable and honors AbortSignal with AbortError (C5-GV-01b)", async () => {
    const logger = makeLogger();
    const prompts = {
      load: async () => ({
        prompt_version: "p1",
        system_template: "prompt_version: {{prompt_version}}",
        tool_descriptions: {},
      }),
    };
    const buildArgs = {
      tenant_id: "default",
      goal_id: GOAL_A,
      phase: "classify" as const,
      attempt: 1,
      awaiting_seq: 1,
      allowed_tools: ["classify", "stop"] as const,
    };

    // closed store -> StoreUnavailable without paths or raw message
    const closedStores = makeInMemoryStores({ events: [], blobs: {}, closed: true });
    const closedBuilder = new ContextBuilder({
      goalView: createStoreGoalView({ ...closedStores, tenant_id: "default" }),
      secrets: { get: () => undefined, allValues: () => [] },
      prompts,
      logger,
    });
    let caught: unknown = null;
    try {
      await closedBuilder.build(buildArgs, new AbortController().signal);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(StoreUnavailableError);
    expect(String(caught)).not.toContain("/var/run/postgresql");

    // aborted query -> AbortError within 1s
    const hangStores = makeInMemoryStores({ events: seedEvents(), blobs: {}, hangQuery: true });
    const hangBuilder = new ContextBuilder({
      goalView: createStoreGoalView({ ...hangStores, tenant_id: "default" }),
      secrets: { get: () => undefined, allValues: () => [] },
      prompts,
      logger,
    });
    const ac = new AbortController();
    const pending = hangBuilder.build(buildArgs, ac.signal);
    setTimeout(() => ac.abort("kill"), 30);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("R16-04 / R52-04: minimal readSnapshot/readEvents stores take the composition tenant", () => {
  it("queries a readSnapshot-only store with deps.tenant_id and still hides a foreign goal", async () => {
    const observed: unknown[] = [];
    const unboundSnapshotPort: EventStorePort = {
      async readSnapshot(_goalId, opts) {
        observed.push(opts?.tenant_id);
        return { events: seedEvents() };
      },
    };
    const artifacts: ArtifactStorePort = {
      async getArtifact() {
        return null;
      },
    };

    const goalView = createStoreGoalView({
      events: unboundSnapshotPort,
      artifacts,
      tenant_id: "default",
    });
    const turnIndex = createStoreTurnIndex({
      events: unboundSnapshotPort,
      tenant_id: "default",
    });
    const sig = new AbortController().signal;

    const owned = await goalView.getGoal(GOAL_A, sig);
    expect(owned.goal_id).toBe(GOAL_A);
    expect(owned.tenant_id).toBe("default");
    await expect(goalView.getGoal(GOAL_C, sig)).rejects.toThrow(StoreUnavailableError);
    const listed = await goalView.listEvents(GOAL_C, sig);
    expect(listed).toEqual([]);
    expect(await goalView.readEvent(GOAL_C, 1, sig)).toBeNull();
    expect(await goalView.readPointer(GOAL_C, `artifact:${SHA_C_ONLY}`, sig)).toBeNull();
    await expect(turnIndex.targetOf(GOAL_C, sig)).rejects.toThrow(StoreUnavailableError);
    expect(await turnIndex.countTurnsStartedBefore(GOAL_C, "classify", TURN_1, sig)).toBe(0);
    expect(observed.length).toBeGreaterThan(0);
    expect(observed.every((tenant) => tenant === "default")).toBe(true);
  });

  it("queries a readEvents-only store with deps.tenant_id and drops rows for another goal", async () => {
    const observed: unknown[] = [];
    const unboundEventsPort: EventStorePort = {
      async readEvents(_goalId, _after, _limit, opts) {
        observed.push(opts?.tenant_id);
        return seedEvents();
      },
    };
    const artifacts: ArtifactStorePort = {
      async getArtifact() {
        return null;
      },
    };

    const goalView = createStoreGoalView({
      events: unboundEventsPort,
      artifacts,
      tenant_id: "default",
    });
    const turnIndex = createStoreTurnIndex({
      events: unboundEventsPort,
      tenant_id: "default",
    });
    const sig = new AbortController().signal;

    const owned = await goalView.getGoal(GOAL_A, sig);
    expect(owned.objective.length).toBeGreaterThan(0);
    await expect(goalView.getGoal(GOAL_C, sig)).rejects.toThrow(StoreUnavailableError);
    expect(await goalView.listEvents(GOAL_C, sig)).toEqual([]);
    await expect(turnIndex.targetOf(GOAL_C, sig)).rejects.toThrow(StoreUnavailableError);
    expect(observed.length).toBeGreaterThan(0);
    expect(observed.every((tenant) => tenant === "default")).toBe(true);
  });

  it("rejects foreign-tenant bound_tenant_id and post-creation bound_tenant_id mutation before querying readSnapshot/readEvents", async () => {
    let foreignCalls = 0;
    const foreignBoundPort: EventStorePort & { bound_tenant_id?: string } = {
      bound_tenant_id: "tenant-other",
      async readSnapshot() {
        foreignCalls += 1;
        return { events: seedEvents() };
      },
      async readEvents() {
        foreignCalls += 1;
        return seedEvents();
      },
    };
    const artifacts: ArtifactStorePort = {
      async getArtifact() {
        return null;
      },
    };

    const goalView = createStoreGoalView({
      events: foreignBoundPort,
      artifacts,
      tenant_id: "default",
    });
    const turnIndex = createStoreTurnIndex({
      events: foreignBoundPort,
      tenant_id: "default",
    });
    // Mutating bound_tenant_id after construction MUST NOT bypass creation-time binding check!
    foreignBoundPort.bound_tenant_id = "default";

    const sig = new AbortController().signal;
    await expect(goalView.getGoal(GOAL_A, sig)).rejects.toThrow(StoreUnavailableError);
    await expect(turnIndex.targetOf(GOAL_A, sig)).rejects.toThrow(StoreUnavailableError);
    expect(foreignCalls).toBe(0);
  });

  it("passes explicit opts.tenant_id matching deps.tenant_id on tenant-bound readSnapshot and readEvents ports so foreign-tenant goals yield 0 rows at the query boundary", async () => {
    const allEvents = seedEvents();
    const observedSnapshotTenants: Array<unknown> = [];
    const observedEventsTenants: Array<unknown> = [];
    let foreignRowsReturned = 0;

    const boundSnapshotPort: EventStorePort & { bound_tenant_id?: string } = {
      bound_tenant_id: "default",
      async readSnapshot(goal_id, callOpts) {
        const tenantArg =
          callOpts && "tenant_id" in callOpts
            ? (callOpts as { tenant_id?: unknown }).tenant_id
            : undefined;
        observedSnapshotTenants.push(tenantArg);
        const rows = allEvents.filter(
          (e) => e.tenant_id === tenantArg && e.goal_id === goal_id,
        );
        if (rows.some((r) => r.tenant_id !== "default")) {
          foreignRowsReturned += 1;
        }
        return { events: rows };
      },
    };

    const boundEventsPort: EventStorePort & { bound_tenant_id?: string } = {
      bound_tenant_id: "default",
      async readEvents(goal_id, afterSeq = 0, limit = 500, callOpts) {
        const tenantArg =
          callOpts && "tenant_id" in callOpts
            ? (callOpts as { tenant_id?: unknown }).tenant_id
            : undefined;
        observedEventsTenants.push(tenantArg);
        const rows = allEvents
          .filter((e) => e.tenant_id === tenantArg && e.goal_id === goal_id && e.goal_seq > afterSeq)
          .sort((a, b) => a.goal_seq - b.goal_seq)
          .slice(0, limit);
        if (rows.some((r) => r.tenant_id !== "default")) {
          foreignRowsReturned += 1;
        }
        return rows;
      },
    };

    const artifacts: ArtifactStorePort = {
      async getArtifact() {
        return null;
      },
    };
    const sig = new AbortController().signal;

    const snapView = createStoreGoalView({
      events: boundSnapshotPort,
      artifacts,
      tenant_id: "default",
    });
    const snapIdx = createStoreTurnIndex({
      events: boundSnapshotPort,
      tenant_id: "default",
    });
    const evView = createStoreGoalView({
      events: boundEventsPort,
      artifacts,
      tenant_id: "default",
    });
    const evIdx = createStoreTurnIndex({
      events: boundEventsPort,
      tenant_id: "default",
    });

    const snapGoal = await snapView.getGoal(GOAL_A, sig);
    const snapTarget = await snapIdx.targetOf(GOAL_A, sig);
    const evGoal = await evView.getGoal(GOAL_A, sig);
    const evTarget = await evIdx.targetOf(GOAL_A, sig);

    expect(snapGoal.tenant_id).toBe("default");
    expect(snapGoal.goal_id).toBe(GOAL_A);
    expect(snapTarget.fixture).toBe("fix-math");
    expect(evGoal.tenant_id).toBe("default");
    expect(evGoal.goal_id).toBe(GOAL_A);
    expect(evTarget.fixture).toBe("fix-math");

    // Cross-tenant GOAL_C query passes tenant_id="default" at the store boundary -> 0 rows fetched -> StoreUnavailable
    await expect(snapView.getGoal(GOAL_C, sig)).rejects.toThrow(StoreUnavailableError);
    await expect(evView.getGoal(GOAL_C, sig)).rejects.toThrow(StoreUnavailableError);

    expect(observedSnapshotTenants.length).toBeGreaterThanOrEqual(3);
    expect(observedSnapshotTenants.every((t) => t === "default")).toBe(true);
    expect(observedEventsTenants.length).toBeGreaterThanOrEqual(3);
    expect(observedEventsTenants.every((t) => t === "default")).toBe(true);
    expect(foreignRowsReturned).toBe(0);
  });
});
