// R3-4 TDD tests:
// - A1-#8: concurrent same-key submit racing into full capacity re-checks findGoalByExternalRef before returning 429 (replays 200 or 409 conflict).
// - A1-#9: server.close() tracks HTTP listener/request completion independently of inFlightWrites and rejects on shutdown timeout with 0 pending writes.
// - A2-Imp3: ApiClientFactory("http") does NOT conflate HTTP Date header with DB clock server_now_ms.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { requestHash } from "../../../src/shared-kernel/index.js";
import {
  ApiClientFactory,
  createHttpServer,
  followGoal,
  type ControlLogger,
  type ControlTelemetry,
  type ControlTraceService,
  type ReadinessChecks,
} from "../../../src/control/index.js";
import {
  createGoalService,
  type ArtifactStorePort,
  type GoalStorePort,
  type GoalViewRecord,
  type TrustedFixtureLoaderPort,
} from "../../../src/orchestration/index.js";

const REPO_ROOT = resolve(process.cwd());
const OPENAPI_TEXT = readFileSync(resolve(REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8");
const G1 = "g_01JD00000000000000000000G1";
const T1 = "t_01JD00000000000000000000T1";
const TV = "viewer-token-0123456789abcdef012345";
const TO = "operator-token-0123456789abcdef0123";
const TA = "admin-token-0123456789abcdef0123456";

function makeLogger(): ControlLogger {
  const log: ControlLogger = {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => log,
  };
  return log;
}

function makeTelemetry(): ControlTelemetry {
  return {
    startSpan: () => ({ setAttr: () => undefined, end: () => undefined }),
    counter: () => ({ inc: () => undefined }),
    histogram: () => ({ observe: () => undefined }),
  };
}

function okReadiness(): ReadinessChecks {
  return {
    db: async () => ({ ok: true }),
    migrations: async () => ({ ok: true }),
    artifacts: async () => ({ ok: true }),
    scheduler_loop: async () => ({ ok: true }),
    runtime: async () => ({ ok: true }),
  };
}

const dummyTraceService: ControlTraceService = {
  getTrace: async () => null,
};

const emptyFixtureLoader: TrustedFixtureLoaderPort = {
  loadForTarget: () => null,
};

function makeValidGoalBody(objective = "Fix off-by-one bug"): Record<string, unknown> {
  return {
    trigger: "local-ci",
    objective,
    target: {
      kind: "local-fixture",
      fixture: "shop",
      scenario: "off-by-one",
      base_commit: "a".repeat(40),
      allowed_scope: ["src/**"],
    },
    acceptance: { command_id: "test" },
    evidence_inline: [{ kind: "ci_log", content: "not ok 1 - fails" }],
  };
}

describe("R3-4 capacity idempotency re-check, server.close() HTTP tracking, and HTTP Date clock separation", () => {
  it("A1-#8: concurrent same-key submit racing into full capacity re-checks findGoalByExternalRef before 429 (replays 200 on same body, 409 on diff body, 429 on genuinely new key)", async () => {
    const bodyA = makeValidGoalBody("Fix off-by-one bug");
    const bodyB = makeValidGoalBody("Different objective for conflict");
    const hashA = requestHash(bodyA);
    const committedGoal: GoalViewRecord = { id: G1, state: "classify" };

    // Case 1: Same key + same body wins race between first findGoalByExternalRef and countActiveGoals
    let findCalls1 = 0;
    let createCalls1 = 0;
    let replayAuditAction1: string | undefined;
    let putBlobCalls1 = 0;
    let racyRecord1: { goal: GoalViewRecord; request_hash: string } | null = null;

    const store1: GoalStorePort = {
      findGoalByExternalRef: async () => {
        findCalls1 += 1;
        return racyRecord1;
      },
      countActiveGoals: async () => {
        // Simulate concurrent commit taking the last active slot with the SAME idempotency key + body!
        racyRecord1 = { goal: committedGoal, request_hash: hashA };
        return 1;
      },
      createGoal: async (input) => {
        createCalls1 += 1;
        replayAuditAction1 = input.audit.action;
        return { created: false, goal: committedGoal };
      },
      getGoal: async () => null,
      listGoalEvents: async () => ({ events: [], next_after: null, has_more: false }),
      requestGoalKill: async () => null,
      requestGlobalKill: async () => ({ kill_id: "kill-00000000000000000000000000000000", goal_ids: [] }),
    };
    const artifacts1: ArtifactStorePort = {
      putBlob: async () => {
        putBlobCalls1 += 1;
        return { sha256: "a".repeat(64) };
      },
    };
    const svc1 = createGoalService({
      store: store1,
      artifactStore: artifacts1,
      fixtureLoader: emptyFixtureLoader,
      maxActiveGoals: 1,
      flags: { "worker.real": false, "sandbox.container": false },
      knownSecrets: [],
      limitsDefaults: { guard_output_bytes_max: 4_194_304 },
    });

    const replayRes = await svc1.submitGoal({
      idempotencyKey: "r3-capacity-race-key-0001",
      rawBody: bodyA,
      actorRole: "operator",
      requestId: "r_race_1",
    });
    expect(replayRes).toEqual({ created: false, goal: committedGoal });
    expect(findCalls1).toBe(2);
    expect(createCalls1).toBe(1);
    expect(replayAuditAction1).toBe("goal_submit_replay");
    expect(putBlobCalls1).toBe(0);

    // Case 2: Same key + DIFFERENT body committed during race -> 409 idempotency_conflict (NOT 429)
    let racyRecord2: { goal: GoalViewRecord; request_hash: string } | null = null;
    const svc2 = createGoalService({
      store: {
        ...store1,
        findGoalByExternalRef: async () => racyRecord2,
        countActiveGoals: async () => {
          racyRecord2 = { goal: committedGoal, request_hash: hashA };
          return 1;
        },
      },
      artifactStore: artifacts1,
      fixtureLoader: emptyFixtureLoader,
      maxActiveGoals: 1,
      flags: { "worker.real": false, "sandbox.container": false },
      knownSecrets: [],
      limitsDefaults: { guard_output_bytes_max: 4_194_304 },
    });
    await expect(
      svc2.submitGoal({
        idempotencyKey: "r3-capacity-race-key-0001",
        rawBody: bodyB,
        actorRole: "operator",
        requestId: "r_race_2",
      }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });

    // Case 3: Genuinely new key at full capacity -> 429 too_many_active_goals with 0 blob writes
    let putBlobCalls3 = 0;
    const svc3 = createGoalService({
      store: {
        ...store1,
        findGoalByExternalRef: async () => null,
        countActiveGoals: async () => 1,
      },
      artifactStore: {
        putBlob: async () => {
          putBlobCalls3 += 1;
          return { sha256: "b".repeat(64) };
        },
      },
      fixtureLoader: emptyFixtureLoader,
      maxActiveGoals: 1,
      flags: { "worker.real": false, "sandbox.container": false },
      knownSecrets: [],
      limitsDefaults: { guard_output_bytes_max: 4_194_304 },
    });
    await expect(
      svc3.submitGoal({
        idempotencyKey: "r3-capacity-brand-new-0003",
        rawBody: bodyA,
        actorRole: "operator",
        requestId: "r_race_3",
      }),
    ).rejects.toMatchObject({ code: "too_many_active_goals" });
    expect(putBlobCalls3).toBe(0);
  });

  it("A1-#9: server.close() rejects on shutdown timeout when an HTTP read request is still open with 0 pending writes", async () => {
    let enteredRead!: () => void;
    const readStarted = new Promise<void>((r) => {
      enteredRead = r;
    });
    let releaseRead: (() => void) | undefined;

    const srv = createHttpServer({
      openApiYaml: OPENAPI_TEXT,
      tokens: { viewer: TV, operator: TO, admin: TA },
      allowNonLoopback: false,
      logger: makeLogger(),
      telemetry: makeTelemetry(),
      goalService: {
        submitGoal: async () => ({ created: true, goal: { id: G1 } }),
        getGoal: async () => {
          enteredRead();
          await new Promise<void>((resolveRead) => {
            releaseRead = resolveRead;
          });
          return { id: G1, state: "classify" };
        },
        getGoalEvents: async () => null,
        killGoal: async () => ({ kill_id: "kill-00000000000000000000000000000000" }),
        killAll: async () => ({ kill_id: "kill-00000000000000000000000000000000", goal_ids: [] }),
      },
      traceService: dummyTraceService,
      readiness: okReadiness(),
      auditSink: { recordOperatorAction: async () => undefined },
      readTimeoutMs: 5_000,
      shutdownTimeoutMs: 60,
    });

    let addr: string | null = null;
    try {
      try {
        addr = await srv.listen({ host: "127.0.0.1", port: 0 });
      } catch (err) {
        if ((err as { code?: string }).code !== "EPERM") throw err;
      }

      // Start an in-flight GET read (0 pending writes!)
      const inFlightRead = addr
        ? fetch(`${addr}/v1/goals/${G1}`, {
            headers: { authorization: `Bearer ${TV}`, connection: "close" },
          }).catch(() => undefined)
        : srv
            .inject({
              method: "GET",
              url: `/v1/goals/${G1}`,
              headers: { authorization: `Bearer ${TV}` },
            })
            .catch(() => undefined);

      await readStarted;

      // inFlightWrites is empty, yet an HTTP read request/connection is still open -> close() MUST reject!
      await expect(srv.close()).rejects.toThrow(/shutdown drain timed out/i);

      releaseRead?.();
      await inFlightRead;
    } finally {
      releaseRead?.();
    }
  });

  it("A2-Imp3: ApiClientFactory('http') ignores HTTP Date header for server_now_ms so followGoal does not conflate API wall clock with DB clock", async () => {
    const events = [
      {
        goal_id: G1,
        goal_seq: 1,
        type: "outbox.enqueued",
        ts: "2026-11-28T00:00:00.000Z",
        task_id: T1,
        payload: { kind: "start_worker", task_id: T1 },
      },
      {
        goal_id: G1,
        goal_seq: 2,
        type: "goal.stopped",
        ts: "2026-11-28T00:00:01.000Z",
        task_id: null,
        payload: { reason: "kill_switch" },
      },
    ];

    const client = ApiClientFactory.create("http", {
      baseUrl: "http://127.0.0.1:8787",
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: {
          get(name: string) {
            return name.toLowerCase() === "date" ? "Sat, 28 Nov 2026 12:00:00 GMT" : null;
          },
        },
        text: async () => JSON.stringify({ events, next_after: null, has_more: false }),
      }),
    }).port;

    const page = await client.getGoalEvents(G1, { after: 0, limit: 500 }, "viewer-tok");
    expect(page.server_now_ms).toBeUndefined();

    // Without a DB-sourced server_now_ms (R12-02 / C7-API-09), followGoal MUST NOT short-circuit or close
    // post-kill drain using HTTP Date or client wall clock while open worker task has not exited!
    let sleeps = 0;
    let fakeClock = Date.parse("2026-11-28T00:00:02.000Z");
    const res = await followGoal({
      goalId: G1,
      fetchPage: async (after, limit) => {
        const p = await client.getGoalEvents(G1, { after, limit }, "viewer-tok");
        return {
          events: [...p.events],
          next_after: p.has_more === false ? null : p.next_after,
          ...(p.server_now_ms !== undefined ? { server_now_ms: p.server_now_ms } : {}),
        };
      },
      onEvent: () => undefined,
      pollIntervalMs: 5,
      drainTimeoutMs: 25,
      waitTimeoutMs: 60,
      nowMs: () => fakeClock,
      sleep: async (ms) => {
        sleeps += 1;
        fakeClock += ms;
      },
    });
    expect(res.timedOut, "without authoritative DB clock, client wall clock MUST NOT prematurely close drain").toBe(
      true,
    );
    expect(sleeps).toBeGreaterThanOrEqual(10);
  });
});
