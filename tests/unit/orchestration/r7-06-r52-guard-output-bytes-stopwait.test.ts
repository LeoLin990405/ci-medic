// R7-06 Canon TDD tests (A1 C7, A2 #4: H-18 stop-wait, R52, Q-C7-D-17, C7-API-04):
// 1. C7 MUST NOT hardcode the held R52 default (`guard_output_bytes_max: 4_194_304`) in DEFAULT_LIMITS
//    or accept `limits_override.guard_output_bytes_max` by default.
// 2. When `limitsDefaults.guard_output_bytes_max` is omitted, submitGoal fails closed with
//    GoalServiceError("not_ready") (HTTP 503) BEFORE any putBlob or createGoal write.
// 3. When a scenario carries `limits_override.guard_output_bytes_max` (in ANY nodeEnv, including
//    `NODE_ENV=test`), submitGoal fails closed with GoalServiceError("not_ready") (HTTP 503) and 0 side effects.
// 4. When explicitly configured via constructed C1 `limitsDefaults: { guard_output_bytes_max }` without an R52
//    scenario override, normal submission produces a C1-valid 18-key limits_snapshot.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createHttpServer } from "../../../src/control/index.js";
import {
  createGoalService,
  DEFAULT_LIMITS,
  GoalServiceError,
} from "../../../src/orchestration/index.js";
import type {
  ArtifactBlobStorePort,
  GoalEventStorePort,
  GoalViewRecord,
  TrustedFixtureLoaderPort,
} from "../../../src/orchestration/ports/goal-service-ports.js";

const REPO_ROOT = resolve(process.cwd());
const BASE_COMMIT = "1111111111111111111111111111111111111111";
const DEFAULT_FLAGS = {
  "worker.real": false,
  "sandbox.container": false,
  "review.llm": false,
  "trigger.github": false,
  "workflow.large": false,
  "telemetry.otlp": false,
} as const;

function makeFixtureHarness(limitsOverride?: Record<string, unknown>) {
  const manifest = {
    name: "shop",
    allowed_scope: ["src/**"],
    acceptance: { command_id: "test", argv: ["node", "--test"], report: "tap" },
    scenarios: [
      {
        id: "off-by-one",
        prd_scenario: "PRD-S1",
        base_commit: BASE_COMMIT,
        description: "off by one",
        flags: { ...DEFAULT_FLAGS },
        ...(limitsOverride ? { limits_override: limitsOverride } : {}),
        script: "scenarios/off-by-one/script.json",
        mock: "scenarios/off-by-one/mock.json",
      },
    ],
  };
  const manifestBytes = JSON.stringify(manifest);
  const manifestSha = createHash("sha256").update(manifestBytes).digest("hex");

  const fixtureLoader: TrustedFixtureLoaderPort = {
    loadForTarget(name) {
      if (name !== "shop") return null;
      return {
        manifestBytes,
        lockEntry: {
          manifest_sha256: manifestSha,
          scenarios: [{ id: "off-by-one", base_commit: BASE_COMMIT }],
        },
        fsFacts: {
          repoRoot: "/repo",
          fixturesRoot: "/repo/fixtures",
          manifest: { realpath: "/repo/fixtures/shop/cimedic.json", isSymlink: false, isFile: true },
          refs: [
            {
              path: "scenarios/off-by-one/script.json",
              realpath: "/repo/fixtures/shop/scenarios/off-by-one/script.json",
              isSymlink: false,
              isFile: true,
            },
            {
              path: "scenarios/off-by-one/mock.json",
              realpath: "/repo/fixtures/shop/scenarios/off-by-one/mock.json",
              isSymlink: false,
              isFile: true,
              text: JSON.stringify({ mode: "noop" }),
            },
          ],
        },
      };
    },
  };

  let putBlobCalls = 0;
  let createGoalCalls = 0;
  const createdDrafts: Array<Record<string, unknown>> = [];

  const artifactStore: ArtifactBlobStorePort = {
    async putBlob(bytes) {
      putBlobCalls += 1;
      const text = typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8");
      return { sha256: createHash("sha256").update(text).digest("hex"), bytes: Buffer.byteLength(text, "utf8") };
    },
    async getArtifact() {
      return null;
    },
  };

  const store: GoalEventStorePort = {
    async findGoalByExternalRef() {
      return null;
    },
    async countActiveGoals() {
      return 0;
    },
    async createGoal(input) {
      createGoalCalls += 1;
      createdDrafts.push(input.draft.payload);
      return {
        created: true,
        goal: {
          id: "g_01JD000000000000000000R7",
          state: "classify",
          outcome: null,
          stop_reason: null,
          objective: String(input.draft.payload["objective"] ?? ""),
          target: {
            kind: "local-fixture",
            fixture: "shop",
            scenario: "off-by-one",
            base_commit: BASE_COMMIT,
            allowed_scope: ["src/**"],
          },
          budget: { max_tokens: 300_000, max_agent_turns: 16, max_worker_runs: 6, max_wall_clock_s: 1_800 },
          spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        } as GoalViewRecord,
        events: [],
      };
    },
    async getGoal() {
      return null;
    },
    async readEvents() {
      return [];
    },
    async requestKill() {
      return { goal_ids: [] };
    },
    async resumeKill() {
      return { goal_ids: [] };
    },
    async recordOperatorAction() {
      return undefined;
    },
  };

  return {
    fixtureLoader,
    artifactStore,
    store,
    getCounts: () => ({ putBlobCalls, createGoalCalls }),
    createdDrafts,
  };
}

const VALID_BODY = {
  objective: "Fix shop/off-by-one: 1 failing test",
  target: {
    kind: "local-fixture",
    fixture: "shop",
    scenario: "off-by-one",
    base_commit: BASE_COMMIT,
    allowed_scope: ["src/**"],
  },
  acceptance: { command_id: "test" },
  evidence_inline: [{ kind: "ci_log", content: "# fail 1\n" }],
  trigger: "local-ci",
};

describe("R7-06 R52 guard_output_bytes_max H-18 stop-wait alignment", () => {
  it("A1 C7 / A2 #4: DEFAULT_LIMITS does not hardcode guard_output_bytes_max and unconfigured createGoalService fails closed with not_ready (HTTP 503) and 0 writes", async () => {
    // 1. DEFAULT_LIMITS must NOT ship the held R52 constant
    expect("guard_output_bytes_max" in (DEFAULT_LIMITS as Record<string, unknown>)).toBe(false);

    // 2. GoalService without limitsDefaults.guard_output_bytes_max fails closed with not_ready (0 blob puts, 0 store writes)
    const h = makeFixtureHarness();
    const svc = createGoalService({
      store: h.store,
      artifactStore: h.artifactStore,
      fixtureLoader: h.fixtureLoader,
      flags: { ...DEFAULT_FLAGS },
      knownSecrets: [],
      maxActiveGoals: 5,
      nodeEnv: "test",
    });

    await expect(
      svc.submitGoal({
        idempotencyKey: "k-r7-06-unconfigured",
        rawBody: VALID_BODY,
        actorRole: "operator",
        requestId: "r_01JD00000000000000000001",
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof GoalServiceError && err.code === "not_ready");
    expect(h.getCounts()).toEqual({ putBlobCalls: 0, createGoalCalls: 0 });

    // 3. Through HTTP POST /v1/goals -> returns 503 not_ready (never 201!)
    const opTok = "operator-token-0123456789abcdef01234567";
    const srv = createHttpServer({
      openApiYaml: readFileSync(join(REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8"),
      tokens: {
        viewer: "viewer-token-0123456789abcdef0123456789",
        operator: opTok,
        admin: "admin-token-0123456789abcdef01234567890",
      },
      allowNonLoopback: false,
      logger: { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } },
      telemetry: {
        startSpan: () => ({ setAttr() {}, recordError() {}, end() {} }),
        counter: () => ({ inc() {} }),
        histogram: () => ({ observe() {} }),
      },
      goalService: svc,
      artifactStore: h.artifactStore,
      readinessChecks: { db: async () => true, sandbox: async () => true, artifacts: async () => true },
      writeConfinement: "seatbelt",
    });
    try {
      const res = await srv.inject({
        method: "POST",
        url: "/v1/goals",
        headers: {
          authorization: `Bearer ${opTok}`,
          "idempotency-key": "k-r7-06-http-unconfigured",
          "content-type": "application/json",
        },
        body: JSON.stringify(VALID_BODY),
      });
      expect(res.status).toBe(503);
      expect(res.json()).toMatchObject({ error: { code: "not_ready" } });
      expect(h.getCounts()).toEqual({ putBlobCalls: 0, createGoalCalls: 0 });
    } finally {
      await srv.close();
    }
  });

  it("A1 C7 / A2 #4 / R9-07 A2 #6: scenario limits_override.guard_output_bytes_max ALWAYS fails closed with not_ready in both test and production", async () => {
    // Case A: Configured default in NODE_ENV=test with scenario override -> fails closed with not_ready
    const hA = makeFixtureHarness({ guard_output_bytes_max: 2048 });
    const svcA = createGoalService({
      store: hA.store,
      artifactStore: hA.artifactStore,
      fixtureLoader: hA.fixtureLoader,
      flags: { ...DEFAULT_FLAGS },
      knownSecrets: [],
      maxActiveGoals: 5,
      nodeEnv: "test",
      limitsDefaults: { guard_output_bytes_max: 4_194_304 },
    });

    await expect(
      svcA.submitGoal({
        idempotencyKey: "k-r7-06-ovr-no-optin",
        rawBody: VALID_BODY,
        actorRole: "operator",
        requestId: "r_01JD00000000000000000002",
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof GoalServiceError && err.code === "not_ready");
    expect(hA.getCounts()).toEqual({ putBlobCalls: 0, createGoalCalls: 0 });

    // Case B: Production mode with scenario override -> fails closed with not_ready
    const hB = makeFixtureHarness({ guard_output_bytes_max: 2048 });
    const svcB = createGoalService({
      store: hB.store,
      artifactStore: hB.artifactStore,
      fixtureLoader: hB.fixtureLoader,
      flags: { ...DEFAULT_FLAGS },
      knownSecrets: [],
      maxActiveGoals: 5,
      nodeEnv: "production",
      limitsDefaults: { guard_output_bytes_max: 4_194_304 },
    });

    await expect(
      svcB.submitGoal({
        idempotencyKey: "k-r7-06-ovr-prod",
        rawBody: VALID_BODY,
        actorRole: "operator",
        requestId: "r_01JD00000000000000000003",
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof GoalServiceError && err.code === "not_ready");
    expect(hB.getCounts()).toEqual({ putBlobCalls: 0, createGoalCalls: 0 });
  });

  it("A1 C7 / A2 #4 / R9-07 A2 #6: explicitly configured limitsDefaults succeeds with C1 18-key limits_snapshot and rejects any scenario R52 override", async () => {
    // Case A: Explicit limitsDefaults without scenario override -> succeeds with 18 keys matching configured default
    const h1 = makeFixtureHarness();
    const svc1 = createGoalService({
      store: h1.store,
      artifactStore: h1.artifactStore,
      fixtureLoader: h1.fixtureLoader,
      flags: { ...DEFAULT_FLAGS },
      knownSecrets: [],
      maxActiveGoals: 5,
      nodeEnv: "test",
      limitsDefaults: { guard_output_bytes_max: 4_194_304 },
    });

    const r1 = await svc1.submitGoal({
      idempotencyKey: "test-idem-orch-r7-06-case1",
      rawBody: VALID_BODY,
      actorRole: "operator",
      requestId: "r_01JD00000000000000000004",
    });
    expect(r1.created).toBe(true);
    const snap1 = h1.createdDrafts[0]?.["limits_snapshot"] as Record<string, number>;
    expect(Object.keys(snap1)).toHaveLength(18);
    expect(snap1["guard_output_bytes_max"]).toBe(4_194_304);

    // Case B: Even if an untyped caller attempts to smuggle allowR52OverrideForTest: true, scenario R52 override fails closed with not_ready
    const h2 = makeFixtureHarness({ guard_output_bytes_max: 2048 });
    const svc2 = createGoalService({
      store: h2.store,
      artifactStore: h2.artifactStore,
      fixtureLoader: h2.fixtureLoader,
      flags: { ...DEFAULT_FLAGS },
      knownSecrets: [],
      maxActiveGoals: 5,
      nodeEnv: "test",
      limitsDefaults: { guard_output_bytes_max: 4_194_304 },
      ...({ allowR52OverrideForTest: true } as Record<string, unknown>),
    });

    await expect(
      svc2.submitGoal({
        idempotencyKey: "k-r7-06-smuggled-optin",
        rawBody: VALID_BODY,
        actorRole: "operator",
        requestId: "r_01JD00000000000000000005",
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof GoalServiceError && err.code === "not_ready");
    expect(h2.getCounts()).toEqual({ putBlobCalls: 0, createGoalCalls: 0 });
  });
});
