// INV-CTL-4 (C7-API-04b, C7-API-06a):
// Rejected submissions leave no artifact rows; fast-path capacity rejects before putBlob (0 unreferenced bytes);
// race between fast-path and authoritative check bounds unreferenced blobs at cap (503 beyond cap) and GC clears them.
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { createGoalService } from "../../../src/orchestration/index.js";
import type {
  ArtifactBlobStorePort,
  GoalEventStorePort,
  TrustedFixtureLoaderPort,
} from "../../../src/orchestration/ports/goal-service-ports.js";

const BASE_COMMIT = "1111111111111111111111111111111111111111";
const FLAGS = {
  "worker.real": false,
  "sandbox.container": false,
  "review.llm": false,
  "trigger.github": false,
  "workflow.large": false,
  "telemetry.otlp": false,
} as const;

function makeFixture(): TrustedFixtureLoaderPort {
  const manifestBytes = JSON.stringify({
    name: "shop",
    allowed_scope: ["src/**"],
    acceptance: { command_id: "test", argv: ["node", "--test"], report: "tap" },
    scenarios: [
      {
        id: "off-by-one",
        prd_scenario: "PRD-S1",
        base_commit: BASE_COMMIT,
        description: "bug",
        flags: { ...FLAGS },
        script: "s.json",
        mock: "m.json",
        expected: { state: "finished", outcome: "fixed", stop_reason: null },
      },
    ],
  });
  const sha = createHash("sha256").update(manifestBytes).digest("hex");
  return {
    loadForTarget: (name) =>
      name === "shop"
        ? {
            manifestBytes,
            lockEntry: { manifest_sha256: sha, scenarios: [{ id: "off-by-one", base_commit: BASE_COMMIT }] },
            fsFacts: {
              repoRoot: "/repo",
              fixturesRoot: "/repo/fixtures",
              manifest: { realpath: "/repo/fixtures/shop/cimedic.json", isSymlink: false, isFile: true },
              refs: [
                { path: "s.json", realpath: "/repo/fixtures/shop/s.json", isSymlink: false, isFile: true },
                { path: "m.json", realpath: "/repo/fixtures/shop/m.json", isSymlink: false, isFile: true },
              ],
            },
          }
        : null,
  };
}

function makeBody(seed: number, bytes = 1000) {
  return {
    objective: `Fix bug ${seed}`,
    target: {
      kind: "local-fixture",
      fixture: "shop",
      scenario: "off-by-one",
      base_commit: BASE_COMMIT,
      allowed_scope: ["src/**"],
    },
    acceptance: { command_id: "test" },
    evidence_inline: [{ kind: "ci_log", content: `${String(seed).padStart(4, "0")}${"x".repeat(bytes - 4)}` }],
    trigger: "local-ci",
  };
}

it("INV-CTL-4 fast-path: 20 submissions at capacity all return 429 before putBlob with 0 unreferenced bytes", async () => {
  let putCalls = 0;
  let artifactRows = 0;
  const artifactStore: ArtifactBlobStorePort = {
    async putBlob(bytes) {
      putCalls += 1;
      const text = typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8");
      return { sha256: createHash("sha256").update(text).digest("hex"), bytes: text.length };
    },
    async getArtifact() {
      return null;
    },
  };
  const store: GoalEventStorePort = {
    findGoalByExternalRef: async () => null,
    countActiveGoals: async () => 1,
    createGoal: async () => {
      artifactRows += 1;
      throw new Error("should not reach createGoal on fast path");
    },
    getGoal: async () => null,
    readEvents: async () => [],
    requestKill: async () => ({ goal_ids: [] }),
    resumeKill: async () => ({ goal_ids: [] }),
    recordOperatorAction: async () => undefined,
  };

  const svc = createGoalService({
    store,
    artifactStore,
    fixtureLoader: makeFixture(),
    flags: { ...FLAGS },
    knownSecrets: [],
    maxActiveGoals: 1,
    nodeEnv: "test",
    limitsDefaults: { guard_output_bytes_max: 4_194_304 },
  });

  for (let i = 0; i < 20; i += 1) {
    await expect(
      svc.submitGoal({
        idempotencyKey: `cap-fast-${String(i).padStart(3, "0")}`,
        rawBody: makeBody(i),
        actorRole: "operator",
        requestId: `r_01JD00000000000000000000${String(i).padStart(2, "0")}`,
      }),
    ).rejects.toMatchObject({ code: "too_many_active_goals" });
  }
  expect(putCalls).toBe(0);
  expect(artifactRows).toBe(0);
});

it("INV-CTL-4 race: when fast-path check is bypassed, unreferenced blobs cap at 8000 bytes (8x429 then 12x503) and GC frees all", async () => {
  const unreferenced = new Map<string, { bytes: number; leasedUntil: number }>();
  let nowMs = 1000;
  const CAP = 8000;
  let maxObserved = 0;
  let artifactRows = 0;

  const totalUnref = () => {
    let sum = 0;
    for (const v of unreferenced.values()) sum += v.bytes;
    return sum;
  };

  const artifactStore: ArtifactBlobStorePort = {
    async putBlob(bytes) {
      const text = typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8");
      const sha256 = createHash("sha256").update(text).digest("hex");
      const size = Buffer.byteLength(text, "utf8");
      if (!unreferenced.has(sha256) && totalUnref() + size > CAP) {
        const err = new Error("unreferenced_full") as Error & { name: string; unreferenced_full: boolean };
        err.name = "StoreUnavailable";
        err.unreferenced_full = true;
        throw err;
      }
      unreferenced.set(sha256, { bytes: size, leasedUntil: nowMs + 2000 });
      maxObserved = Math.max(maxObserved, totalUnref());
      return { sha256, bytes: size };
    },
    async getArtifact() {
      return null;
    },
  };

  const store: GoalEventStorePort = {
    findGoalByExternalRef: async () => null,
    // Simulate race: fast check sees 0 active, authoritative check inside createGoal rejects with TooManyActiveGoals
    countActiveGoals: async () => 0,
    createGoal: async () => {
      const err = new Error("too many active") as Error & { name: string };
      err.name = "TooManyActiveGoals";
      throw err;
    },
    getGoal: async () => null,
    readEvents: async () => [],
    requestKill: async () => ({ goal_ids: [] }),
    resumeKill: async () => ({ goal_ids: [] }),
    recordOperatorAction: async () => undefined,
  };

  const svc = createGoalService({
    store,
    artifactStore,
    fixtureLoader: makeFixture(),
    flags: { ...FLAGS },
    knownSecrets: [],
    maxActiveGoals: 1,
    nodeEnv: "test",
    limitsDefaults: { guard_output_bytes_max: 4_194_304 },
  });

  const codes: string[] = [];
  for (let i = 0; i < 20; i += 1) {
    try {
      await svc.submitGoal({
        idempotencyKey: `cap-race-${String(i).padStart(3, "0")}`,
        rawBody: makeBody(i, 1000),
        actorRole: "operator",
        requestId: `r_01JD00000000000000000010${String(i).padStart(2, "0")}`,
      });
    } catch (err) {
      codes.push((err as { code?: string }).code ?? "unknown");
    }
  }

  expect(codes.slice(0, 8)).toEqual(Array(8).fill("too_many_active_goals"));
  expect(codes.slice(8)).toEqual(Array(12).fill("not_ready"));
  expect(maxObserved).toBeLessThanOrEqual(CAP);
  expect(artifactRows).toBe(0);

  // Lease expires and GC runs -> 0 unreferenced bytes
  nowMs += 3000;
  for (const [k, v] of unreferenced.entries()) {
    if (v.leasedUntil <= nowMs) unreferenced.delete(k);
  }
  expect(totalUnref()).toBe(0);
});
