// R34-07 (A2 #5): evidence content is redacted FIRST and then truncated to the C1
// `redactThenTruncate` 1 MiB UTF-8 byte cap. A valid request whose redaction markers expand the
// payload past 1 MiB is accepted (2xx), stores a truncated redacted blob with 0 raw-secret leakage,
// and hashes the validated ORIGINAL request for idempotency replay (C7-API-04, C1-CON-09/09a,
// C1-CON-12 T(1048576)).
import { describe, expect, it } from "vitest";
import { redact, requestHash } from "../../../src/shared-kernel/index.js";
import {
  createGoalService,
  GoalServiceError,
  type ArtifactBlobStorePort,
  type GoalEventStorePort,
  type TrustedFixtureLoaderPort,
} from "../../../src/orchestration/index.js";

const MAX_EVIDENCE_BYTES = 1_048_576;
const G1 = "g_01JD00000000000000000000G1";

const emptyFixtureLoader: TrustedFixtureLoaderPort = {
  loadForTarget: () => null,
};

const BASE_FLAGS = {
  "worker.real": false,
  "sandbox.container": false,
  "review.llm": false,
  "trigger.github": false,
  "workflow.large": false,
  "telemetry.otlp": false,
} as const;

function makeStores() {
  const blobs: string[] = [];
  let createCalls = 0;
  let storedReqHash: string | null = null;
  let storedGoal: Record<string, unknown> | null = null;

  const store: GoalEventStorePort = {
    findGoalByExternalRef: async (_src, _ref) => {
      if (!storedGoal || !storedReqHash) return null;
      return { goal: storedGoal, request_hash: storedReqHash };
    },
    countActiveGoals: async () => 0,
    createGoal: async (input) => {
      const reqHash = input.draft.payload["request_hash"] as string;
      if (storedGoal && storedReqHash === reqHash) {
        return { created: false, goal: storedGoal, events: [] };
      }
      createCalls += 1;
      storedReqHash = reqHash;
      storedGoal = { id: G1, state: "classify" };
      return { created: true, goal: storedGoal, events: [] };
    },
    getGoal: async () => storedGoal,
    readEvents: async () => [],
    requestKill: async () => ({ goal_ids: [] }),
    resumeKill: async () => ({ goal_ids: [] }),
    recordOperatorAction: async () => undefined,
  };

  const artifactStore: ArtifactBlobStorePort = {
    putBlob: async (bytes) => {
      const text = typeof bytes === "string" ? bytes : bytes.toString("utf8");
      blobs.push(text);
      return { sha256: "a".repeat(64), bytes: Buffer.byteLength(text, "utf8") };
    },
    getArtifact: async () => null,
  };

  return {
    store,
    artifactStore,
    blobs,
    getCreateCalls: () => createCalls,
    getStoredReqHash: () => storedReqHash,
  };
}

function makeGoalBody(evidenceInline: Array<{ kind: "ci_log" | "worker_output"; content: string }>) {
  return {
    objective: "fix failing cart test",
    trigger: "local-ci",
    target: {
      kind: "local-fixture",
      fixture: "shop",
      scenario: "off-by-one",
      base_commit: "a".repeat(40),
      allowed_scope: ["src/cart.mjs"],
    },
    acceptance: { command_id: "test" },
    evidence_inline: evidenceInline,
  };
}

describe("R34-07 C1 redactThenTruncate 1 MiB evidence cap", () => {
  it("accepts evidence that expands past 1 MiB after redaction, stores a truncated redacted blob, and leaks no raw secret", async () => {
    const secretExpr = "https://u:p@example.com";
    const redactedSample = redact(secretExpr, []).text;
    const growth = Buffer.byteLength(redactedSample, "utf8") - Buffer.byteLength(secretExpr, "utf8");
    expect(growth, "URL password redaction must expand byte length").toBeGreaterThan(0);

    // Raw content is exactly 1 MiB; redaction expands it past the cap.
    const padLen = MAX_EVIDENCE_BYTES - Buffer.byteLength(secretExpr, "utf8");
    const rawContent = `${"x".repeat(padLen)}${secretExpr}`;
    expect(Buffer.byteLength(rawContent, "utf8")).toBe(MAX_EVIDENCE_BYTES);
    expect(Buffer.byteLength(redact(rawContent, []).text, "utf8")).toBeGreaterThan(MAX_EVIDENCE_BYTES);

    const rawBody = makeGoalBody([{ kind: "ci_log", content: rawContent }]);
    const { store, artifactStore, blobs, getCreateCalls, getStoredReqHash } = makeStores();
    const svc = createGoalService({
      store,
      artifactStore,
      fixtureLoader: emptyFixtureLoader,
      flags: BASE_FLAGS,
      knownSecrets: [],
      maxActiveGoals: 5,
      limitsDefaults: { guard_output_bytes_max: 4_194_304 },
    });

    const result = await svc.submitGoal({
      idempotencyKey: "r34-07-overflow-0001",
      rawBody,
      actorRole: "operator",
      requestId: "r_01JD0000000000000000000001",
    });
    expect(result.created).toBe(true);
    expect(getCreateCalls()).toBe(1);
    expect(blobs.length).toBe(1);
    expect(Buffer.byteLength(blobs[0]!, "utf8")).toBeLessThanOrEqual(MAX_EVIDENCE_BYTES);
    expect(blobs[0]).not.toContain(":p@");
    expect(blobs[0]).not.toContain("https://u:p@example.com");
    expect(blobs[0]).toContain("truncated");
    expect(getStoredReqHash()).toBe(requestHash(rawBody));
  });

  it("applies the cap independently to evidence_inline[1] and accepts the mixed request", async () => {
    const secretExpr = "https://u:p@example.com";
    const padLen = MAX_EVIDENCE_BYTES - Buffer.byteLength(secretExpr, "utf8");
    const overflowingContent = `${"y".repeat(padLen)}${secretExpr}`;
    expect(Buffer.byteLength(redact(overflowingContent, []).text, "utf8")).toBeGreaterThan(MAX_EVIDENCE_BYTES);

    const rawBody = makeGoalBody([
      { kind: "ci_log", content: "small valid ci log" },
      { kind: "ci_log", content: overflowingContent },
    ]);
    const { store, artifactStore, blobs, getCreateCalls, getStoredReqHash } = makeStores();
    const svc = createGoalService({
      store,
      artifactStore,
      fixtureLoader: emptyFixtureLoader,
      flags: BASE_FLAGS,
      knownSecrets: [],
      maxActiveGoals: 5,
      limitsDefaults: { guard_output_bytes_max: 4_194_304 },
    });

    const result = await svc.submitGoal({
      idempotencyKey: "r34-07-overflow-0002",
      rawBody,
      actorRole: "operator",
      requestId: "r_01JD0000000000000000000002",
    });
    expect(result.created).toBe(true);
    expect(getCreateCalls()).toBe(1);
    expect(blobs.length).toBe(2);
    expect(blobs[0]).toBe("small valid ci log");
    expect(Buffer.byteLength(blobs[1]!, "utf8")).toBeLessThanOrEqual(MAX_EVIDENCE_BYTES);
    expect(blobs[1]).not.toContain(":p@");
    expect(getStoredReqHash()).toBe(requestHash(rawBody));
  });

  it("keeps exact-cap redaction unchanged and preserves original raw request_hash for idempotent replay", async () => {
    const secretExpr = "https://u:p@example.com";
    const redactedSample = redact(secretExpr, []).text;
    const growth = Buffer.byteLength(redactedSample, "utf8") - Buffer.byteLength(secretExpr, "utf8");
    const padLen = MAX_EVIDENCE_BYTES - Buffer.byteLength(secretExpr, "utf8") - growth;
    const rawContent = `${"z".repeat(padLen)}${secretExpr}`;
    const redactedText = redact(rawContent, []).text;
    expect(Buffer.byteLength(redactedText, "utf8")).toBe(MAX_EVIDENCE_BYTES);

    const rawBody = makeGoalBody([{ kind: "ci_log", content: rawContent }]);
    const { store, artifactStore, blobs, getCreateCalls, getStoredReqHash } = makeStores();
    const svc = createGoalService({
      store,
      artifactStore,
      fixtureLoader: emptyFixtureLoader,
      flags: BASE_FLAGS,
      knownSecrets: [],
      maxActiveGoals: 5,
      limitsDefaults: { guard_output_bytes_max: 4_194_304 },
    });

    const first = await svc.submitGoal({
      idempotencyKey: "r34-07-exact-cap-0003",
      rawBody,
      actorRole: "operator",
      requestId: "r_01JD0000000000000000000003",
    });
    expect(first.created).toBe(true);
    expect(blobs.length).toBe(1);
    expect(Buffer.byteLength(blobs[0]!, "utf8")).toBe(MAX_EVIDENCE_BYTES);
    expect(blobs[0]).not.toContain(":p@");
    expect(getStoredReqHash()).toBe(requestHash(rawBody));

    const replay = await svc.submitGoal({
      idempotencyKey: "r34-07-exact-cap-0003",
      rawBody,
      actorRole: "operator",
      requestId: "r_01JD0000000000000000000004",
    });
    expect(replay.created).toBe(false);
    expect(blobs.length).toBe(1);
    expect(getCreateCalls()).toBe(1);
  });
});
