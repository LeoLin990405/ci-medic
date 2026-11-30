// R1-4 RED/GREEN tests: unknown JSON property name is never echoed in 400 error body,
// and idempotency replay takes precedence over post-submission manifest/env/flag drift.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createGoalService, GoalServiceError, validateGoalCreateBody } from "../../../src/orchestration/index.js";
import type {
  ArtifactBlobStorePort,
  CreateGoalInput,
  GoalEventStorePort,
  GoalViewRecord,
  TrustedFixtureLoaderPort,
} from "../../../src/orchestration/ports/goal-service-ports.js";

const BASE_COMMIT = "1111111111111111111111111111111111111111";
const DEFAULT_FLAGS = {
  "worker.real": false,
  "sandbox.container": false,
  "review.llm": false,
  "trigger.github": false,
  "workflow.large": false,
  "telemetry.otlp": false,
} as const;

function baseValidBody(): Record<string, unknown> {
  return {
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
}

describe("R1-4 Goal validation anti-echo and idempotency replay precedence", () => {
  it("never echoes unknown user property names in bad_input error paths (root, target, budget)", () => {
    const secretProp = "sk-ant-api03-leaked-as-property-name-0123456789";

    const cases: Array<{ body: Record<string, unknown>; expectedParentPath: string }> = [
      { body: { ...baseValidBody(), [secretProp]: true }, expectedParentPath: "/" },
      {
        body: {
          ...baseValidBody(),
          target: { ...(baseValidBody()["target"] as Record<string, unknown>), [secretProp]: "x" },
        },
        expectedParentPath: "/target",
      },
      {
        body: {
          ...baseValidBody(),
          budget: { max_tokens: 1000, [secretProp]: 1 },
        },
        expectedParentPath: "/budget",
      },
    ];

    for (const { body, expectedParentPath } of cases) {
      let caught: unknown;
      try {
        validateGoalCreateBody(body, []);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(GoalServiceError);
      const err = caught as GoalServiceError;
      expect(err.code).toBe("bad_input");
      expect(err.path).toBe(expectedParentPath);
      expect(JSON.stringify({ code: err.code, message: err.message, path: err.path })).not.toContain(secretProp);
    }
  });

  it("replays an existing Goal (200) even if manifest limits_override or nodeEnv changed after initial creation", async () => {
    let manifestHasLimitsOverride = false;
    const blobs = new Map<string, string>();
    const byRef = new Map<string, { goal: GoalViewRecord; request_hash: string }>();
    const makeManifest = () => {
      const m = {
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
            script: "scenarios/off-by-one/script.json",
            mock: "scenarios/off-by-one/mock.json",
            ...(manifestHasLimitsOverride ? { limits_override: { guard_silent_s: 30 } } : {}),
          },
        ],
      };
      const manifestBytes = JSON.stringify(m);
      const manifestSha = createHash("sha256").update(manifestBytes).digest("hex");
      return { manifestBytes, manifestSha };
    };

    const fixtureLoader: TrustedFixtureLoaderPort = {
      loadForTarget(name) {
        if (name !== "shop") return null;
        const { manifestBytes, manifestSha } = makeManifest();
        return {
          manifestBytes,
          lockEntry: { manifest_sha256: manifestSha, scenarios: [{ id: "off-by-one", base_commit: BASE_COMMIT }] },
          fsFacts: {
            repoRoot: "/repo",
            fixturesRoot: "/repo/fixtures",
            manifest: { realpath: "/repo/fixtures/shop/cimedic.json", isSymlink: false, isFile: true },
            refs: [
              { path: "scenarios/off-by-one/script.json", realpath: "/repo/fixtures/shop/scenarios/off-by-one/script.json", isSymlink: false, isFile: true },
              { path: "scenarios/off-by-one/mock.json", realpath: "/repo/fixtures/shop/scenarios/off-by-one/mock.json", isSymlink: false, isFile: true },
            ],
          },
        };
      },
    };

    const artifactStore: ArtifactBlobStorePort = {
      async putBlob(bytes) {
        const text = typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8");
        const sha256 = createHash("sha256").update(text).digest("hex");
        blobs.set(sha256, text);
        return { sha256, bytes: Buffer.byteLength(text, "utf8") };
      },
      async getArtifact(_g, sha256) {
        return blobs.get(sha256) ?? null;
      },
    };

    const store: GoalEventStorePort = {
      async findGoalByExternalRef(_source, ref) {
        return byRef.get(ref) ?? null;
      },
      async countActiveGoals() {
        return byRef.size;
      },
      async createGoal(input: CreateGoalInput) {
        const ref = String(input.draft.payload["external_ref"]);
        const reqHash = String(input.draft.payload["request_hash"]);
        const hit = byRef.get(ref);
        if (hit) {
          if (hit.request_hash !== reqHash) {
            const e = new Error("conflict") as Error & { name: string };
            e.name = "IdempotencyConflict";
            throw e;
          }
          return { created: false, goal: hit.goal, events: [] };
        }
        const goal: GoalViewRecord = {
          id: "g_01JD0000000000000000000001",
          tenant_id: "default",
          source: "api",
          external_ref: ref,
          related_goal_id: null,
          objective: String(input.draft.payload["objective"]),
          target: input.draft.payload["target"] as Record<string, unknown>,
          size: null,
          state: "classify",
          outcome: null,
          stop_reason: null,
          budget: input.draft.payload["budget"] as Record<string, number>,
          spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
          created_at: "2026-11-28T00:00:00.000Z",
          updated_at: "2026-11-28T00:00:00.000Z",
          last_event_seq: 1,
          last_event_hash: "a".repeat(64),
        };
        byRef.set(ref, { goal, request_hash: reqHash });
        return { created: true, goal, events: [] };
      },
      async getGoal() {
        return null;
      },
      async listGoalEvents() {
        return null;
      },
      async appendGoalKill() {
        return { kill_id: "kill-" + "0".repeat(32) };
      },
      async appendGlobalKill() {
        return { kill_id: "kill-" + "0".repeat(32), goal_ids: [] };
      },
    };

    const svc = createGoalService({
      store,
      artifactStore,
      fixtureLoader,
      flags: { ...DEFAULT_FLAGS },
      knownSecrets: [],
      maxActiveGoals: 1,
      nodeEnv: "production",
      limitsDefaults: { guard_output_bytes_max: 4_194_304 },
    });

    const body = baseValidBody();
    const first = await svc.submitGoal({
      idempotencyKey: "k-replay-precedence",
      rawBody: body,
      actorRole: "operator",
      requestId: "r_01JD0000000000000000000001",
    });
    expect(first.created).toBe(true);

    // Mutate manifest so a fresh submission in production would fail limits_override validation!
    manifestHasLimitsOverride = true;

    const replay = await svc.submitGoal({
      idempotencyKey: "k-replay-precedence",
      rawBody: body,
      actorRole: "operator",
      requestId: "r_01JD0000000000000000000002",
    });
    expect(replay.created).toBe(false);
    expect(replay.goal.id).toBe(first.goal.id);
  });
});
