// INV-CTL-5 (C7-API-07a):
// Evidence blobs are durably written and leased BEFORE createGoal commits;
// expired orphan reuse renews lease; R43 artifact_missing retries putBlob + createGoal ONCE,
// and maps a second artifact_missing to 503 not_ready with zero Goal/artifact rows.
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { createGoalService } from "../../../src/orchestration/index.js";
import type {
  ArtifactBlobStorePort,
  GoalEventStorePort,
  GoalViewRecord,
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

const BODY = {
  objective: "Fix cart",
  target: {
    kind: "local-fixture",
    fixture: "shop",
    scenario: "off-by-one",
    base_commit: BASE_COMMIT,
    allowed_scope: ["src/**"],
  },
  acceptance: { command_id: "test" },
  evidence_inline: [{ kind: "ci_log", content: "# fail 3\nnot ok 1 - total" }],
  trigger: "local-ci",
};

it("INV-CTL-5 normal & reuse-orphan: putBlob runs before createGoal and renews expired orphan lease so evidence is immediately readable", async () => {
  const order: string[] = [];
  let nowMs = 10_000;
  const blobs = new Map<string, { content: string; leasedUntil: number; refs: Set<string> }>();
  const existingSha = createHash("sha256").update("# fail 3\nnot ok 1 - total").digest("hex");
  // Pre-seed an expired orphan blob
  blobs.set(existingSha, { content: "# fail 3\nnot ok 1 - total", leasedUntil: 5_000, refs: new Set() });

  const gc = () => {
    for (const [sha, entry] of blobs.entries()) {
      if (entry.refs.size === 0 && entry.leasedUntil <= nowMs) blobs.delete(sha);
    }
  };

  const artifactStore: ArtifactBlobStorePort = {
    async putBlob(bytes) {
      order.push("putBlob");
      const content = typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8");
      const sha256 = createHash("sha256").update(content).digest("hex");
      const prev = blobs.get(sha256);
      blobs.set(sha256, { content, leasedUntil: nowMs + 600_000, refs: prev?.refs ?? new Set() });
      // Trigger GC right after putBlob (before createGoal commits): must NOT delete renewed blob!
      gc();
      return { sha256, bytes: Buffer.byteLength(content, "utf8") };
    },
    async getArtifact(goalId, sha256) {
      const entry = blobs.get(sha256);
      if (!entry || !entry.refs.has(goalId)) return null;
      return entry.content;
    },
  };

  const store: GoalEventStorePort = {
    findGoalByExternalRef: async () => null,
    countActiveGoals: async () => 0,
    async createGoal(input) {
      order.push("createGoal");
      const goalId = "g_01JD0000000000000000000051";
      for (const a of input.artifacts) {
        const b = blobs.get(a.sha256);
        if (!b) throw Object.assign(new Error("artifact_missing"), { name: "InvalidEvent", code: "artifact_missing" });
        b.refs.add(goalId);
      }
      const goal: GoalViewRecord = { id: goalId, state: "classify" };
      return { created: true, goal, events: [] };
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
    maxActiveGoals: 5,
    nodeEnv: "test",
    limitsDefaults: { guard_output_bytes_max: 4_194_304 },
  });

  const res = await svc.submitGoal({
    idempotencyKey: "vis-reuse-001",
    rawBody: BODY,
    actorRole: "operator",
    requestId: "r_01JD0000000000000000000051",
  });
  expect(order).toEqual(["putBlob", "createGoal"]);
  expect(await artifactStore.getArtifact(String(res.goal["id"]), existingSha)).toBe("# fail 3\nnot ok 1 - total");
});

it("INV-CTL-5 R43 lease-expiry: retries putBlob + createGoal once on artifact_missing and succeeds", async () => {
  let putCalls = 0;
  let createCalls = 0;
  const blobs = new Map<string, string>();
  const refs = new Map<string, Set<string>>();

  const artifactStore: ArtifactBlobStorePort = {
    async putBlob(bytes) {
      putCalls += 1;
      const content = typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8");
      const sha256 = createHash("sha256").update(content).digest("hex");
      blobs.set(sha256, content);
      // First put gets reclaimed before createGoal commits
      if (putCalls === 1) blobs.delete(sha256);
      return { sha256, bytes: Buffer.byteLength(content, "utf8") };
    },
    async getArtifact(goalId, sha256) {
      if (!refs.get(goalId)?.has(sha256)) return null;
      return blobs.get(sha256) ?? null;
    },
  };

  const store: GoalEventStorePort = {
    findGoalByExternalRef: async () => null,
    countActiveGoals: async () => 0,
    async createGoal(input) {
      createCalls += 1;
      for (const a of input.artifacts) {
        if (!blobs.has(a.sha256)) {
          throw Object.assign(new Error("artifact_missing"), { name: "InvalidEvent", code: "artifact_missing" });
        }
      }
      const goalId = "g_01JD0000000000000000000052";
      refs.set(goalId, new Set(input.artifacts.map((a) => a.sha256)));
      return { created: true, goal: { id: goalId, state: "classify" }, events: [] };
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
    maxActiveGoals: 5,
    nodeEnv: "test",
    limitsDefaults: { guard_output_bytes_max: 4_194_304 },
  });

  const res = await svc.submitGoal({
    idempotencyKey: "vis-expiry-01",
    rawBody: BODY,
    actorRole: "operator",
    requestId: "r_01JD0000000000000000000052",
  });
  expect(res.created).toBe(true);
  expect(putCalls).toBe(2);
  expect(createCalls).toBe(2);
  const sha = createHash("sha256").update("# fail 3\nnot ok 1 - total").digest("hex");
  expect(await artifactStore.getArtifact("g_01JD0000000000000000000052", sha)).toBe("# fail 3\nnot ok 1 - total");
});

it("INV-CTL-5 R43 lease-expiry-twice: second artifact_missing returns 503 not_ready with 0 goals", async () => {
  let putCalls = 0;
  let createCalls = 0;

  const artifactStore: ArtifactBlobStorePort = {
    async putBlob(bytes) {
      putCalls += 1;
      const content = typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8");
      return { sha256: createHash("sha256").update(content).digest("hex"), bytes: Buffer.byteLength(content, "utf8") };
    },
    async getArtifact() {
      return null;
    },
  };

  const store: GoalEventStorePort = {
    findGoalByExternalRef: async () => null,
    countActiveGoals: async () => 0,
    async createGoal() {
      createCalls += 1;
      throw Object.assign(new Error("artifact_missing"), { name: "InvalidEvent", code: "artifact_missing" });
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
    maxActiveGoals: 5,
    nodeEnv: "test",
    limitsDefaults: { guard_output_bytes_max: 4_194_304 },
  });

  await expect(
    svc.submitGoal({
      idempotencyKey: "vis-expiry-02",
      rawBody: BODY,
      actorRole: "operator",
      requestId: "r_01JD0000000000000000000053",
    }),
  ).rejects.toMatchObject({ code: "not_ready" });
  expect(putCalls).toBe(2);
  expect(createCalls).toBe(2);
});
