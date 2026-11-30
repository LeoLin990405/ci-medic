// R24-03 Canon TDD (A1 #3 + A2 #3): awaitBounded must take a LAZY thunk so an expired/aborted deadline
// issues 0 recordOperatorAction calls; late rejections after timeout must produce 0 unhandledRejection;
// and Promise.reject(undefined) must ALWAYS reject -> 503 not_ready (never an unaudited 404).
import { afterEach, describe, expect, it } from "vitest";
import { createGoalService } from "../../../src/orchestration/application/goal-service.js";
import type { GoalEventStorePort } from "../../../src/orchestration/ports/goal-service-ports.js";

const G_UNKNOWN = "g_01JD0000000000000000000099";

function goalNotFound(): Error {
  const err = new Error("not found");
  err.name = "GoalNotFound";
  return err;
}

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
      throw goalNotFound();
    },
    recordOperatorAction: async () => undefined,
    serverNowMs: () => Date.now(),
    ...overrides,
  };
}

function makeService(store: GoalEventStorePort) {
  return createGoalService({
    store,
    artifactStore: { putBlob: async () => ({ sha256: "hash", bytes: 0 }), getArtifact: async () => null },
    fixtureLoader: { loadForTarget: () => null },
    flags: {},
    knownSecrets: [],
    maxActiveGoals: 5,
  });
}

let unhandled = 0;
const onUnhandled = (): void => {
  unhandled += 1;
};

describe("R24-03 lazy bounded audit with empty/undefined rejection handling", () => {
  afterEach(() => {
    process.removeListener("unhandledRejection", onUnhandled);
    unhandled = 0;
  });

  it("A1 #3: past-deadline GoalNotFound issues 0 recordOperatorAction calls and returns 503 with 0 unhandledRejection", async () => {
    process.on("unhandledRejection", onUnhandled);
    let calls = 0;
    const store = baseStore({
      requestKill: () =>
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(goalNotFound()), 40);
        }),
      recordOperatorAction: () => {
        calls += 1;
        return new Promise(() => undefined);
      },
    });
    const svc = makeService(store);
    await expect(
      svc.killGoal({
        goalId: G_UNKNOWN,
        idempotencyKey: "kill-r24-lazy01",
        actorRole: "operator",
        requestId: "r_01JD0000000000000000000001",
        deadlineMs: Date.now() + 20,
      }),
    ).rejects.toMatchObject({ code: "not_ready" });
    expect(calls, "expired deadline must NOT start the audit write").toBe(0);
    await new Promise((r) => setTimeout(r, 60));
    expect(unhandled).toBe(0);
  });

  it("A2 #3: in-flight audit times out at deadline and rejects later with 0 unhandledRejection and 503", async () => {
    process.on("unhandledRejection", onUnhandled);
    const store = baseStore({
      requestKill: async () => {
        throw goalNotFound();
      },
      recordOperatorAction: () =>
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(new Error("late audit rejection")), 80);
        }),
    });
    const svc = makeService(store);
    await expect(
      svc.killGoal({
        goalId: G_UNKNOWN,
        idempotencyKey: "kill-r24-lazy02",
        actorRole: "operator",
        requestId: "r_01JD0000000000000000000002",
        deadlineMs: Date.now() + 30,
      }),
    ).rejects.toMatchObject({ code: "not_ready" });
    await new Promise((r) => setTimeout(r, 120));
    expect(unhandled, "late rejection after timeout must be handled").toBe(0);
  });

  it("A2 #3: Promise.reject(undefined) audit rejects to 503 not_ready, never an unaudited 404", async () => {
    process.on("unhandledRejection", onUnhandled);
    const store = baseStore({
      requestKill: async () => {
        throw goalNotFound();
      },
      recordOperatorAction: () => Promise.reject(undefined),
    });
    const svc = makeService(store);
    let caught: unknown;
    try {
      await svc.killGoal({
        goalId: G_UNKNOWN,
        idempotencyKey: "kill-r24-lazy03",
        actorRole: "operator",
        requestId: "r_01JD0000000000000000000003",
        deadlineMs: Date.now() + 5000,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    expect((caught as { code?: string }).code).toBe("not_ready");
    expect((caught as { code?: string }).code).not.toBe("not_found");
    await new Promise((r) => setTimeout(r, 20));
    expect(unhandled).toBe(0);
  });

  it("A1 #3: a successful audit still returns 404 not_found for an unknown goal (regression)", async () => {
    const store = baseStore({
      requestKill: async () => {
        throw goalNotFound();
      },
      recordOperatorAction: async () => undefined,
    });
    const svc = makeService(store);
    await expect(
      svc.killGoal({
        goalId: G_UNKNOWN,
        idempotencyKey: "kill-r24-lazy04",
        actorRole: "operator",
        requestId: "r_01JD0000000000000000000004",
      }),
    ).rejects.toMatchObject({ code: "not_found" });
  });
});