// INV-CTL-1 (C7-AUD-01):
// Every accepted state-changing action records exactly one operator_audit row in the SAME transaction as the action;
// a rolled-back transaction leaves 0 goals, 0 artifact rows, and 0 audit rows.
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { createGoalService } from "../../../src/orchestration/index.js";
import type {
  ArtifactBlobStorePort,
  GoalEventStorePort,
  GoalViewRecord,
  StoreAuditRecord,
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

it("INV-CTL-1: audit rows match all five accepted actions and rollback leaves zero audit rows", async () => {
  const committedGoals = new Map<string, { goal: GoalViewRecord; request_hash: string }>();
  const committedAudit: StoreAuditRecord[] = [];
  let failCreateCommit = false;
  let seq = 0;

  const store: GoalEventStorePort = {
    findGoalByExternalRef: async (_src, ref) => committedGoals.get(ref) ?? null,
    countActiveGoals: async () => committedGoals.size,
    async createGoal(input) {
      const ref = String(input.draft.payload["external_ref"]);
      const reqHash = String(input.draft.payload["request_hash"]);
      const existing = committedGoals.get(ref);
      if (existing) {
        if (input.audit) committedAudit.push({ ...input.audit, action: "goal_submit_replay", target: String(existing.goal["id"]) });
        return { created: false, goal: existing.goal, events: [] };
      }
      // Atomic tx simulation: if commit fails, neither goal nor audit commits.
      if (failCreateCommit) {
        throw Object.assign(new Error("tx failed before commit"), { name: "StoreUnavailable" });
      }
      seq += 1;
      const goalId = `g_01JD000000000000000000000${seq}`;
      const goal: GoalViewRecord = { id: goalId, state: "classify" };
      committedGoals.set(ref, { goal, request_hash: reqHash });
      if (input.audit) committedAudit.push({ ...input.audit, target: goalId });
      return { created: true, goal, events: [] };
    },
    getGoal: async () => null,
    readEvents: async () => [],
    async requestKill(target, _actor, _killId, opts) {
      if (target !== "*" && !Array.from(committedGoals.values()).some((x) => x.goal["id"] === target)) {
        throw Object.assign(new Error("not found"), { name: "GoalNotFound" });
      }
      committedAudit.push(opts.audit);
      return { goal_ids: target === "*" ? Array.from(committedGoals.values()).map((x) => String(x.goal["id"])) : [target] };
    },
    resumeKill: async () => ({ goal_ids: [] }),
    async recordOperatorAction(entry) {
      committedAudit.push(entry);
    },
  };

  const artifactStore: ArtifactBlobStorePort = {
    putBlob: async (bytes) => {
      const text = typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8");
      return { sha256: createHash("sha256").update(text).digest("hex"), bytes: text.length };
    },
    getArtifact: async () => null,
  };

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
        flags: { ...FLAGS },
        script: "scenarios/off-by-one/script.json",
        mock: "scenarios/off-by-one/mock.json",
      },
    ],
  };
  const manifestBytes = JSON.stringify(manifest);
  const manifestSha = createHash("sha256").update(manifestBytes).digest("hex");

  const svc = createGoalService({
    store,
    artifactStore,
    fixtureLoader: {
      loadForTarget(name) {
        if (name !== "shop") return null;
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
    },
    flags: { ...FLAGS },
    knownSecrets: [],
    maxActiveGoals: 5,
    limitsDefaults: { guard_output_bytes_max: 4_194_304 },
  });

  const body = {
    objective: "Fix bug",
    target: {
      kind: "local-fixture",
      fixture: "shop",
      scenario: "off-by-one",
      base_commit: BASE_COMMIT,
      allowed_scope: ["src/**"],
    },
    acceptance: { command_id: "test" },
    evidence_inline: [{ kind: "ci_log", content: "fail" }],
    trigger: "local-ci",
  };

  // 0. Rolled-back createGoal leaves 0 goals and 0 audit rows (mutation #9)
  failCreateCommit = true;
  await expect(
    svc.submitGoal({ idempotencyKey: "k-rollback-1", rawBody: body, actorRole: "operator", requestId: "r_01JD0000000000000000000000" }),
  ).rejects.toMatchObject({ code: "not_ready" });
  expect(committedGoals.size).toBe(0);
  expect(committedAudit.length).toBe(0);
  failCreateCommit = false;

  // 1. goal_submit
  const created = await svc.submitGoal({ idempotencyKey: "k-audit-001", rawBody: body, actorRole: "operator", requestId: "r_01JD0000000000000000000001" });
  // 2. goal_submit_replay
  await svc.submitGoal({ idempotencyKey: "k-audit-001", rawBody: body, actorRole: "operator", requestId: "r_01JD0000000000000000000002" });
  // 3. goal_kill
  await svc.killGoal({ goalId: String(created.goal["id"]), idempotencyKey: "k-kill-001", actorRole: "operator", requestId: "r_01JD0000000000000000000003" });
  // 4. goal_kill_not_found
  await expect(
    svc.killGoal({ goalId: "g_01JD0000000000000000000099", idempotencyKey: "k-kill-002", actorRole: "operator", requestId: "r_01JD0000000000000000000004" }),
  ).rejects.toMatchObject({ code: "not_found" });
  // 5. kill_global
  await svc.killAll({ idempotencyKey: "k-kill-003", actorRole: "admin", requestId: "r_01JD0000000000000000000005", budgetMs: 8000 });

  expect(committedAudit.map((r) => [r.action, r.request_id])).toEqual([
    ["goal_submit", "r_01JD0000000000000000000001"],
    ["goal_submit_replay", "r_01JD0000000000000000000002"],
    ["goal_kill", "r_01JD0000000000000000000003"],
    ["goal_kill_not_found", "r_01JD0000000000000000000004"],
    ["kill_global", "r_01JD0000000000000000000005"],
  ]);
});
