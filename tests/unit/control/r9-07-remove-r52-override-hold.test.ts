// R9-07 TDD regression tests (Auditor 2 #6: H-18 stop-wait R52 / Q-C7-D-17):
// 1. Deliverable GoalService and goal-validation paths MUST NOT expose or honor `allowR52OverrideForTest`.
// 2. Both `buildLimitsSnapshot` and `GoalService.submitGoal` MUST fail closed with `GoalServiceError("not_ready")`
//    (HTTP 503, 0 blob/store writes) whenever `limitsDefaults.guard_output_bytes_max` is omitted OR whenever a
//    trusted scenario declares `limits_override.guard_output_bytes_max` — even in `NODE_ENV=test` and even if
//    an untyped caller passes `allowR52OverrideForTest: true`.
// 3. Injecting constructed C1 `limitsDefaults` directly (with no scenario `guard_output_bytes_max` override)
//    still succeeds cleanly and preserves non-R52 test overrides (e.g. `guard_repeat_tool_n`).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { buildLimitsSnapshot } from "../../../src/orchestration/application/goal-validation.js";
import {
  createGoalService,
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
          id: "g_01JD000000000000000000R9",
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
    manifestBytes,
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

describe("R9-07 H-18 R52 stop-wait cleanup: remove allowR52OverrideForTest completely", () => {
  it("A2 #6: allowR52OverrideForTest is completely absent from goal-validation.ts and goal-service.ts", () => {
    const gvSrc = readFileSync(resolve(REPO_ROOT, "src/orchestration/application/goal-validation.ts"), "utf8");
    const gsSrc = readFileSync(resolve(REPO_ROOT, "src/orchestration/application/goal-service.ts"), "utf8");
    expect(gvSrc).not.toContain("allowR52OverrideForTest");
    expect(gsSrc).not.toContain("allowR52OverrideForTest");
  });

  it("A2 #6: scenario limits_override.guard_output_bytes_max ALWAYS fails closed with not_ready in NODE_ENV=test even if an untyped caller passes allowR52OverrideForTest: true", async () => {
    const h = makeFixtureHarness({ guard_output_bytes_max: 2048 });

    // Direct buildLimitsSnapshot check with untyped allowR52OverrideForTest: true
    let directErr: unknown = null;
    try {
      buildLimitsSnapshot(
        h.manifestBytes,
        "off-by-one",
        "test",
        {
          limitsDefaults: { guard_output_bytes_max: 4_194_304 },
          allowR52OverrideForTest: true,
        } as Record<string, unknown> as Parameters<typeof buildLimitsSnapshot>[3],
      );
    } catch (err) {
      directErr = err;
    }
    expect(directErr).toBeInstanceOf(GoalServiceError);
    expect((directErr as GoalServiceError).code).toBe("not_ready");

    // Full GoalService.submitGoal check with untyped allowR52OverrideForTest: true
    const svc = createGoalService({
      store: h.store,
      artifactStore: h.artifactStore,
      fixtureLoader: h.fixtureLoader,
      flags: { ...DEFAULT_FLAGS },
      knownSecrets: [],
      maxActiveGoals: 5,
      nodeEnv: "test",
      limitsDefaults: { guard_output_bytes_max: 4_194_304 },
      ...({ allowR52OverrideForTest: true } as Record<string, unknown>),
    });

    await expect(
      svc.submitGoal({
        idempotencyKey: "test-idem-control-r9-07-reject",
        rawBody: VALID_BODY,
        actorRole: "operator",
        requestId: "r_01JD000000000000000000R7",
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof GoalServiceError && err.code === "not_ready");
    expect(h.getCounts()).toEqual({ putBlobCalls: 0, createGoalCalls: 0 });
  });

  it("A2 #6: injecting constructed C1 limitsDefaults directly works cleanly alongside non-R52 test overrides", async () => {
    const h = makeFixtureHarness({ guard_repeat_tool_n: 4 });
    const svc = createGoalService({
      store: h.store,
      artifactStore: h.artifactStore,
      fixtureLoader: h.fixtureLoader,
      flags: { ...DEFAULT_FLAGS },
      knownSecrets: [],
      maxActiveGoals: 5,
      nodeEnv: "test",
      limitsDefaults: { guard_output_bytes_max: 2_097_152 },
    });

    const res = await svc.submitGoal({
      idempotencyKey: "test-idem-control-r9-07-accept",
      rawBody: VALID_BODY,
      actorRole: "operator",
      requestId: "r_01JD000000000000000000R8",
    });
    expect(res.created).toBe(true);
    const snap = h.createdDrafts[0]?.["limits_snapshot"] as Record<string, number>;
    expect(Object.keys(snap)).toHaveLength(18);
    expect(snap["guard_output_bytes_max"]).toBe(2_097_152);
    expect(snap["guard_repeat_tool_n"]).toBe(4);
  });
});
