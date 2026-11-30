// R23-04: bounded fail-closed goal_kill_not_found audit for unknown goals.
import { describe, expect, it } from "vitest";
import { createGoalService } from "../../../src/orchestration/application/goal-service.js";
import type { GoalEventStorePort } from "../../../src/orchestration/ports/goal-service-ports.js";

const G_UNKNOWN = "g_01JD0000000000000000000099";

function baseStore(overrides: Partial<GoalEventStorePort>): GoalEventStorePort {
  return {
    findGoalByExternalRef: async () => null,
    countActiveGoals: async () => 0,
    createGoal: async () => {
      throw new Error("unused");
    },
    getGoal: async () => null,
    readEvents: async () => [],
    requestKill: async () => {
      const err = new Error("not found");
      err.name = "GoalNotFound";
      throw err;
    },
    recordOperatorAction: async () => undefined,
    serverNowMs: () => Date.now(),
    ...overrides,
  };
}

describe("R23-04 unknown goal kill audit bounded and fail-closed", () => {
  it("A2 #4: recordOperatorAction rejection returns 503 not unaudited 404", async () => {
    const store = baseStore({
      recordOperatorAction: async () => {
        const err = new Error("down");
        (err as { name: string }).name = "StoreUnavailable";
        throw err;
      },
    });
    const svc = createGoalService({
      store,
      artifactStore: { put: async () => "hash" },
      fixtureLoader: { loadForTarget: () => null },
      flags: {},
      knownSecrets: [],
      maxActiveGoals: 5,
    });
    await expect(
      svc.killGoal({
        goalId: G_UNKNOWN,
        idempotencyKey: "kill-r23-audit01",
        actorRole: "operator",
        requestId: "r_01JD0000000000000000000001",
      }),
    ).rejects.toMatchObject({ code: "not_ready" });
  });

  it("A2 #4: recordOperatorAction hang respects deadline and returns 503", async () => {
    const store = baseStore({
      recordOperatorAction: () => new Promise(() => undefined),
    });
    const svc = createGoalService({
      store,
      artifactStore: { put: async () => "hash" },
      fixtureLoader: { loadForTarget: () => null },
      flags: {},
      knownSecrets: [],
      maxActiveGoals: 5,
    });
    const deadlineMs = Date.now() + 50;
    await expect(
      svc.killGoal({
        goalId: G_UNKNOWN,
        idempotencyKey: "kill-r23-hang02",
        actorRole: "operator",
        requestId: "r_01JD0000000000000000000002",
        deadlineMs,
      }),
    ).rejects.toMatchObject({ code: "not_ready" });
  });
});