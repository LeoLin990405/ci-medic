// R22-03 Canon TDD test (A1 #4: C7-KILL-02, C7-KILL-02b [client-retry]):
// After `store.requestKill("*")` durably registers the member set via `onRegistered(kId, [g1, g2])`,
// ANY post-registration failure (including a plain member-processing Error, not only StoreUnavailable)
// MUST return 503 not_ready WITH the registered kill_id and redacted diagnostics, so the operator can
// resume the SAME stop with that key (retry with the same Idempotency-Key yields the same kill_id).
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
const TA = "admin-token-0123456789abcdef01234567890";
const G1 = "g_01JD00000000000000000000G1";
const G2 = "g_01JD00000000000000000000G2";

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

const dummyTraceService: ControlTraceService = { getTrace: async () => null };
const emptyFixtureLoader: TrustedFixtureLoaderPort = { loadForTarget: () => null };

type InjectableServer = ControlHttpServer & {
  inject?: (req: {
    method: string;
    url: string;
    headers?: Record<string, string>;
    body?: string;
  }) => Promise<{ status: number; text: string; json: () => unknown }>;
};

describe("R22-03 global kill preserves registered kill_id on ANY post-registration failure", () => {
  it("A1 #4: plain member-processing Error after onRegistered returns 503 not_ready with the durable kill_id and redacted diagnostics", async () => {
    let registeredId: string | null = null;
    let behavior: "plain_error_after_register" | "ok" = "plain_error_after_register";

    const store: GoalEventStorePort = {
      findGoalByExternalRef: async () => null,
      countActiveGoals: async () => 0,
      createGoal: async () => {
        throw new Error("unused");
      },
      getGoal: async () => null,
      readEvents: async () => [],
      requestKill: async (target, _actor, kId, opts) => {
        if (target !== "*") throw new Error("unexpected single-goal kill in this test");
        const o = opts as { onRegistered?: (id: string, goalIds: readonly string[]) => void };
        // Durable registration commits the full member set BEFORE the member-processing failure.
        o.onRegistered?.(kId, [G1, G2]);
        registeredId = kId;
        if (behavior === "plain_error_after_register") {
          throw new Error("member processing boom");
        }
        return { goal_ids: [G1, G2] };
      },
      resumeKill: async () => ({ goal_ids: [G1, G2] }),
      recordOperatorAction: async () => undefined,
    };
    const artifactStore: ArtifactBlobStorePort = {
      putBlob: async () => ({ sha256: "b".repeat(64), bytes: 0 }),
      getArtifact: async () => null,
    };

    const goalService = createGoalService({
      store,
      artifactStore,
      fixtureLoader: emptyFixtureLoader,
      flags: {
        "worker.real": false,
        "sandbox.container": false,
        "review.llm": false,
        "trigger.github": false,
        "workflow.large": false,
        "telemetry.otlp": false,
      },
      knownSecrets: [TA],
      limitsDefaults: { guard_output_bytes_max: 4_194_304 },
      maxActiveGoals: 5,
    });

    const srv = createHttpServer({
      openApiYaml: OPENAPI_TEXT,
      tokens: { viewer: "viewer-token-0123456789abcdef0123456789", operator: "operator-token-0123456789abcdef01234567", admin: TA },
      allowNonLoopback: false,
      logger: makeLogger(),
      telemetry: makeTelemetry(),
      goalService,
      traceService: dummyTraceService,
      readiness: okReadiness(),
      auditSink: { recordOperatorAction: async () => undefined },
      writeBudgetMs: 2_000,
    }) as InjectableServer;

    try {
      const res = await srv.inject!({
        method: "POST",
        url: "/v1/kill",
        headers: {
          authorization: `Bearer ${TA}`,
          "idempotency-key": "r22-03-plain-after-reg-0001",
        },
      });
      expect(res.status, `post-registration plain Error must map to 503, text=${res.text}`).toBe(503);
      const body = res.json() as { error: { code: string; kill_id?: string } };
      expect(body.error.code).toBe("not_ready");
      expect(registeredId).toMatch(/^kill-[0-9a-f]{32}$/);
      expect(body.error.kill_id, "503 MUST carry the durably registered kill_id").toBe(registeredId);
      expect(res.text, "internal diagnostics must stay redacted").not.toContain("member processing boom");

      // Client retry/resume with the SAME Idempotency-Key reaches the SAME durable stop.
      behavior = "ok";
      const retry = await srv.inject!({
        method: "POST",
        url: "/v1/kill",
        headers: {
          authorization: `Bearer ${TA}`,
          "idempotency-key": "r22-03-plain-after-reg-0001",
        },
      });
      expect(retry.status).toBe(202);
      const retryBody = retry.json() as { kill_id: string; goal_ids: string[] };
      expect(retryBody.kill_id).toBe(registeredId);
      expect(retryBody.goal_ids).toEqual([G1, G2]);
    } finally {
      await srv.close();
    }
  }, 15_000);
});