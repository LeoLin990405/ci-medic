// R2-3 Canon TDD tests for A1 #4/#5 and A2 C1/C4:
// - Hard write deadline propagated to store/artifact ports so writes past deadline abort with 0 late commits.
// - Global kill preserves registered kill_id in 503 when failure/timeout occurs after registration (and omits it before).
// - close() rejects when pending writes do not drain within shutdownTimeoutMs.
// - Idempotency-Key matching C1 redaction rules or knownSecrets is rejected with 400, 0 store/blob calls, and 0 echo.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../helpers/repo.js";
import { createHttpServer, type ControlHttpServer } from "../../../src/control/adapters/http/server.js";
import type { ControlTraceService, ReadinessChecks } from "../../../src/control/ports/http-deps.js";
import { createGoalService } from "../../../src/orchestration/application/goal-service.js";
import type {
  ArtifactBlobStorePort,
  GoalEventStorePort,
  TrustedFixtureLoaderPort,
} from "../../../src/orchestration/ports/goal-service-ports.js";

const OPENAPI_TEXT = readFileSync(join(REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8");
const TV = "viewer-token-0123456789abcdef0123456789";
const TO = "operator-token-0123456789abcdef01234567";
const TA = "admin-token-0123456789abcdef01234567890";
const G1 = "g_01JD00000000000000000000G1";

const VALID_BODY = {
  objective: "Fix broken test in shop fixture",
  target: {
    kind: "local-fixture",
    fixture: "shop",
    scenario: "off-by-one",
    base_commit: "a".repeat(40),
    allowed_scope: ["src/**"],
  },
  acceptance: { command_id: "test" },
  evidence_inline: [{ kind: "ci_log", content: "not ok 1 - boom\n# fail 1\n" }],
  trigger: "manual",
};

function okReadiness(): ReadinessChecks {
  return {
    db: async () => true,
    migrations: async () => true,
    events_append_only: async () => true,
    agent_runtime: async () => true,
    flags_preconditions: async () => true,
    sandbox: async () => true,
    sandbox_topology: async () => true,
    scheduler: async () => true,
  };
}

function makeTelemetry() {
  return {
    startSpan: () => ({ setAttr() {}, recordError() {}, end() {} }),
    counter: () => ({ inc() {} }),
    histogram: () => ({ observe() {} }),
  };
}

function makeLogger() {
  const make = () => ({
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => make(),
  });
  return make();
}

const dummyTraceService: ControlTraceService = {
  getTrace: async () => null,
};

const emptyFixtureLoader: TrustedFixtureLoaderPort = {
  loadForTarget: () => null,
};

type InjectableServer = ControlHttpServer & {
  inject?: (req: {
    method: string;
    url: string;
    headers?: Record<string, string>;
    body?: string;
  }) => Promise<{ status: number; text: string; json: () => unknown }>;
};

async function sendReq(
  srv: InjectableServer,
  req: { method: string; url: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; text: string; json: () => unknown }> {
  if (typeof srv.inject === "function") {
    return srv.inject(req);
  }
  const addr = srv.address() ?? (await srv.listen({ host: "127.0.0.1", port: 0 }));
  const res = await fetch(`${addr}${req.url}`, {
    method: req.method,
    ...(req.headers ? { headers: req.headers } : {}),
    ...(req.body !== undefined ? { body: req.body } : {}),
  });
  const text = await res.text();
  return {
    status: res.status,
    text,
    json: () => JSON.parse(text) as unknown,
  };
}

function makeDeadlineAwareStores() {
  let findCalls = 0;
  let countCalls = 0;
  let putCalls = 0;
  let createCalls = 0;
  let killCalls = 0;
  let committedGoals = 0;
  let lastCreateOpts: Record<string, unknown> | undefined;
  let lastPutOpts: Record<string, unknown> | undefined;
  let lastKillOpts: Record<string, unknown> | undefined;
  let createDelayMs = 0;
  let onCreateEntered: (() => void) | undefined;
  let killBehavior: "ok" | "hang_after_register" | "hang_before_register" = "ok";

  const store: GoalEventStorePort = {
    findGoalByExternalRef: async (_src, _ref) => {
      findCalls += 1;
      return null;
    },
    countActiveGoals: async () => {
      countCalls += 1;
      return 0;
    },
    createGoal: async (_input, opts) => {
      createCalls += 1;
      lastCreateOpts = opts as unknown as Record<string, unknown>;
      onCreateEntered?.();
      const optRec = opts as unknown as { deadline_ms?: number; signal?: AbortSignal };
      if (createDelayMs > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, createDelayMs);
          optRec.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
      }
      if (optRec.signal?.aborted || (optRec.deadline_ms !== undefined && Date.now() >= optRec.deadline_ms)) {
        const err = new Error("aborted at deadline");
        err.name = "Aborted";
        throw err;
      }
      committedGoals += 1;
      return {
        created: true,
        goal: { id: G1, state: "stopped", outcome: "stopped", stop_reason: "sandbox_unavailable" },
        events: [],
      };
    },
    getGoal: async () => null,
    readEvents: async () => [],
    requestKill: async (_target, _actor, kId, opts) => {
      killCalls += 1;
      lastKillOpts = opts as unknown as Record<string, unknown>;
      const optRec = opts as unknown as {
        deadline_ms?: number;
        signal?: AbortSignal;
        onRegistered?: (id: string) => void;
      };
      if (killBehavior === "hang_after_register") {
        optRec.onRegistered?.(kId);
        await new Promise<void>((resolve) => {
          const fallback = setTimeout(resolve, 150);
          optRec.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(fallback);
              resolve();
            },
            { once: true },
          );
        });
        const err = Object.assign(new Error("budget exhausted after registration"), {
          name: "StoreUnavailable",
          kill_id: kId,
        });
        throw err;
      }
      if (killBehavior === "hang_before_register") {
        await new Promise<void>((resolve) => {
          const fallback = setTimeout(resolve, 150);
          optRec.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(fallback);
              resolve();
            },
            { once: true },
          );
        });
        const err = Object.assign(new Error("db down before registration"), {
          name: "StoreUnavailable",
        });
        throw err;
      }
      return { goal_ids: [G1] };
    },
    resumeKill: async () => ({ goal_ids: [] }),
    recordOperatorAction: async () => undefined,
  };

  const artifactStore: ArtifactBlobStorePort = {
    putBlob: async (bytes, ...rest: unknown[]) => {
      putCalls += 1;
      lastPutOpts = rest[0] as Record<string, unknown> | undefined;
      return { sha256: "b".repeat(64), bytes: typeof bytes === "string" ? bytes.length : bytes.byteLength };
    },
    getArtifact: async () => null,
  };

  return {
    store,
    artifactStore,
    setCreateDelayMs: (ms: number) => {
      createDelayMs = ms;
    },
    setOnCreateEntered: (cb: (() => void) | undefined) => {
      onCreateEntered = cb;
    },
    setKillBehavior: (b: "ok" | "hang_after_register" | "hang_before_register") => {
      killBehavior = b;
    },
    stats: () => ({
      findCalls,
      countCalls,
      putCalls,
      createCalls,
      killCalls,
      committedGoals,
      lastCreateOpts,
      lastPutOpts,
      lastKillOpts,
    }),
  };
}

describe("R2-3 HTTP write deadlines, kill_id preservation, close() drain rejection, and Idempotency-Key secrets", () => {
  it("A1 #4 / A2 C1: propagates hard write deadline and AbortSignal to store/artifact ports so late commits after 503 are prevented", async () => {
    const harness = makeDeadlineAwareStores();
    let markCreateEntered!: () => void;
    const createEntered = new Promise<void>((r) => {
      markCreateEntered = r;
    });
    harness.setOnCreateEntered(markCreateEntered);
    harness.setCreateDelayMs(800);

    const goalService = createGoalService({
      store: harness.store,
      artifactStore: harness.artifactStore,
      fixtureLoader: emptyFixtureLoader,
      flags: {
        "worker.real": false,
        "sandbox.container": false,
        "review.llm": false,
        "trigger.github": false,
        "workflow.large": false,
        "telemetry.otlp": false,
      },
      knownSecrets: [TO, TA],
      limitsDefaults: { guard_output_bytes_max: 4_194_304 },
      maxActiveGoals: 5,
    });

    const srv = createHttpServer({
      openApiYaml: OPENAPI_TEXT,
      tokens: { viewer: TV, operator: TO, admin: TA },
      allowNonLoopback: false,
      logger: makeLogger(),
      telemetry: makeTelemetry(),
      goalService,
      traceService: dummyTraceService,
      readiness: okReadiness(),
      auditSink: { recordOperatorAction: async () => undefined },
      writeBudgetMs: 300,
    });

    try {
      const reqPromise = sendReq(srv, {
        method: "POST",
        url: "/v1/goals",
        headers: {
          authorization: `Bearer ${TO}`,
          "content-type": "application/json",
          "idempotency-key": "r2-deadline-test-0001",
        },
        body: JSON.stringify(VALID_BODY),
      });
      // Deterministic entry barrier: confirm createGoal has been entered BEFORE writeBudgetMs trips!
      await createEntered;
      const res = await reqPromise;
      expect(res.status).toBe(503);

      // Wait briefly past abort handling to prove NO late commit occurs after 503!
      await new Promise((r) => setTimeout(r, 100));
      const s = harness.stats();
      expect(typeof s.lastCreateOpts?.["deadline_ms"]).toBe("number");
      expect((s.lastCreateOpts?.["signal"] as AbortSignal | undefined)?.aborted).toBe(true);
      expect(typeof s.lastPutOpts?.["deadline_ms"]).toBe("number");
      expect(s.committedGoals).toBe(0);
    } finally {
      await srv.close();
    }
  });

  it("A1 #4 / A2 C1: global kill preserves registered kill_id in 503 after registration and omits kill_id on pre-registration timeout", async () => {
    const harness = makeDeadlineAwareStores();
    const goalService = createGoalService({
      store: harness.store,
      artifactStore: harness.artifactStore,
      fixtureLoader: emptyFixtureLoader,
      flags: {
        "worker.real": false,
        "sandbox.container": false,
        "review.llm": false,
        "trigger.github": false,
        "workflow.large": false,
        "telemetry.otlp": false,
      },
      knownSecrets: [TO, TA],
      limitsDefaults: { guard_output_bytes_max: 4_194_304 },
      maxActiveGoals: 5,
    });

    const srv = createHttpServer({
      openApiYaml: OPENAPI_TEXT,
      tokens: { viewer: TV, operator: TO, admin: TA },
      allowNonLoopback: false,
      logger: makeLogger(),
      telemetry: makeTelemetry(),
      goalService,
      traceService: dummyTraceService,
      readiness: okReadiness(),
      auditSink: { recordOperatorAction: async () => undefined },
      writeBudgetMs: 60,
    });

    try {
      // Case 1: Durable registration committed before timeout -> 503 MUST carry kill_id
      harness.setKillBehavior("hang_after_register");
      const afterReg = await sendReq(srv, {
        method: "POST",
        url: "/v1/kill",
        headers: {
          authorization: `Bearer ${TA}`,
          "idempotency-key": "r2-global-kill-after-reg-0001",
        },
      });
      expect(afterReg.status).toBe(503);
      const afterBody = afterReg.json() as { error: { code: string; kill_id?: string } };
      expect(afterBody.error.code).toBe("not_ready");
      expect(afterBody.error.kill_id).toMatch(/^kill-[0-9a-f]{32}$/);

      // Case 2: Failure before registration -> 503 MUST NOT fabricate kill_id
      harness.setKillBehavior("hang_before_register");
      const beforeReg = await sendReq(srv, {
        method: "POST",
        url: "/v1/kill",
        headers: {
          authorization: `Bearer ${TA}`,
          "idempotency-key": "r2-global-kill-before-reg-0001",
        },
      });
      expect(beforeReg.status).toBe(503);
      const beforeBody = beforeReg.json() as { error: { code: string; kill_id?: string } };
      expect(beforeBody.error.code).toBe("not_ready");
      expect(beforeBody.error.kill_id).toBeUndefined();
    } finally {
      await srv.close();
    }
  });

  it("A2 C1: close() rejects explicitly when pending detached writes do not drain within shutdownTimeoutMs", async () => {
    let releaseHungWrite: (() => void) | undefined;
    const srv = createHttpServer({
      openApiYaml: OPENAPI_TEXT,
      tokens: { viewer: TV, operator: TO, admin: TA },
      allowNonLoopback: false,
      logger: makeLogger(),
      telemetry: makeTelemetry(),
      goalService: {
        submitGoal: () =>
          new Promise((resolve) => {
            releaseHungWrite = () => resolve({ created: true, goal: { id: G1 } });
          }),
        getGoal: async () => null,
        getGoalEvents: async () => null,
        killGoal: async () => ({ kill_id: "kill-00000000000000000000000000000000" }),
        killAll: async () => ({ kill_id: "kill-00000000000000000000000000000000", goal_ids: [] }),
      },
      traceService: dummyTraceService,
      readiness: okReadiness(),
      auditSink: { recordOperatorAction: async () => undefined },
      writeBudgetMs: 40,
      shutdownTimeoutMs: 60,
    });

    try {
      const res = await sendReq(srv, {
        method: "POST",
        url: "/v1/goals",
        headers: {
          authorization: `Bearer ${TO}`,
          "content-type": "application/json",
          "idempotency-key": "r2-close-hung-write-0001",
        },
        body: "{}",
      });
      expect(res.status).toBe(503);
      await expect(srv.close()).rejects.toThrow(/shutdown drain timed out/i);
    } finally {
      releaseHungWrite?.();
    }
  });

  it("A1 #5 / A2 C4: rejects Idempotency-Key matching C1 secret rules or knownSecrets with 400, 0 store/blob calls, and 0 echo", async () => {
    const harness = makeDeadlineAwareStores();
    const anthropicSecret = "sk-ant-api03-1234567890abcdef1234567890abcdef";
    const githubSecret = "ghp_1234567890abcdef1234567890abcdef1234";

    const goalService = createGoalService({
      store: harness.store,
      artifactStore: harness.artifactStore,
      fixtureLoader: emptyFixtureLoader,
      flags: {
        "worker.real": false,
        "sandbox.container": false,
        "review.llm": false,
        "trigger.github": false,
        "workflow.large": false,
        "telemetry.otlp": false,
      },
      knownSecrets: [TV, TO, TA],
      limitsDefaults: { guard_output_bytes_max: 4_194_304 },
      maxActiveGoals: 5,
    });

    const srv = createHttpServer({
      openApiYaml: OPENAPI_TEXT,
      tokens: { viewer: TV, operator: TO, admin: TA },
      allowNonLoopback: false,
      logger: makeLogger(),
      telemetry: makeTelemetry(),
      goalService,
      traceService: dummyTraceService,
      readiness: okReadiness(),
      auditSink: { recordOperatorAction: async () => undefined },
    });

    try {
      for (const secretKey of [anthropicSecret, githubSecret, TO]) {
        const rGoal = await sendReq(srv, {
          method: "POST",
          url: "/v1/goals",
          headers: {
            authorization: `Bearer ${TO}`,
            "content-type": "application/json",
            "idempotency-key": secretKey,
          },
          body: JSON.stringify(VALID_BODY),
        });
        expect(rGoal.status).toBe(400);
        expect((rGoal.json() as { error: { code: string } }).error.code).toBe("bad_input");
        expect(rGoal.text).not.toContain(secretKey);

        const rKill = await sendReq(srv, {
          method: "POST",
          url: `/v1/goals/${G1}/kill`,
          headers: {
            authorization: `Bearer ${TO}`,
            "idempotency-key": secretKey,
          },
        });
        expect(rKill.status).toBe(400);
        expect(rKill.text).not.toContain(secretKey);

        const rKillAll = await sendReq(srv, {
          method: "POST",
          url: "/v1/kill",
          headers: {
            authorization: `Bearer ${TA}`,
            "idempotency-key": secretKey,
          },
        });
        expect(rKillAll.status).toBe(400);
        expect(rKillAll.text).not.toContain(secretKey);
      }

      // Direct GoalService call must ALSO reject secret Idempotency-Key before any store/blob call
      await expect(
        goalService.submitGoal({
          idempotencyKey: anthropicSecret,
          rawBody: VALID_BODY,
          actorRole: "operator",
          requestId: "r_01JD00000000000000000000R1",
        }),
      ).rejects.toMatchObject({ code: "bad_input", path: "/Idempotency-Key" });

      const s = harness.stats();
      expect(s.findCalls).toBe(0);
      expect(s.countCalls).toBe(0);
      expect(s.putCalls).toBe(0);
      expect(s.createCalls).toBe(0);
      expect(s.killCalls).toBe(0);
    } finally {
      await srv.close();
    }
  });
});
