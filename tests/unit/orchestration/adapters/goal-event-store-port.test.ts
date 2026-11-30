import { describe, expect, it, vi } from "vitest";
import { createGoalEventStorePort, type EventStoreWithGoalQueries } from "../../../../src/orchestration/adapters/goal-event-store-port.js";
import type { EventStore } from "../../../../src/orchestration/ports/event-store.js";

const target = {
  kind: "local-fixture", origin: "fixture", fixture: "shop", scenario: "off-by-one",
  base_commit: "d4ebec1ec6f7ea39eb68f8075baf2d6af1890667", allowed_scope: ["src/**"], manifest_sha256: "a".repeat(64),
};
const budget = { max_tokens: 10, max_agent_turns: 2, max_worker_runs: 1, max_wall_clock_s: 30 };
const spent = { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 };
const received = { type: "goal.received", payload: { target, budget } };

function mockStore(overrides: Partial<EventStoreWithGoalQueries> = {}): EventStoreWithGoalQueries {
  return {
    createGoal: vi.fn(async () => ({
      created: true,
      goal: {
        id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV", goal_id: "internal", state: "classify", outcome: null,
        stop_reason: null, spent, last_hash: "private", request_hash: "private",
      },
      events: [received],
    })),
    getGoal: vi.fn(async () => ({
      id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV", state: "working", outcome: null, stop_reason: null,
      target, budget, spent: { tokens: 1, agent_turns: 0, worker_runs: 0, wall_clock_s: 1 }, last_hash: "private", request_hash: "private",
    })),
    ...overrides,
  } as unknown as EventStoreWithGoalQueries;
}

const publicKeys = ["id", "state", "outcome", "stop_reason", "target", "budget", "spent"];

it("passes the C7 registration observer through to C2 alongside the abort signal", async () => {
  const requestKill = vi.fn<EventStore["requestKill"]>().mockResolvedValue({ goal_ids: ["goal"] });
  const port = createGoalEventStorePort(mockStore({ requestKill }));
  const signal = new AbortController().signal;
  const onRegistered = vi.fn();
  const audit = { role: "admin", action: "kill_global", target: "*", request_id: "request", kill_id: "kill" } as const;

  await expect(port.requestKill("*", "operator:admin", "kill", { request_id: "request", audit, signal, onRegistered }))
    .resolves.toEqual({ goal_ids: ["goal"] });
  expect(requestKill).toHaveBeenCalledExactlyOnceWith(
    "*", "operator:admin", "kill", { request_id: "request", audit }, { signal, onRegistered },
  );
  expect(onRegistered).not.toHaveBeenCalled();
});

describe("C7 GoalEventStorePort public Goal projection", () => {
  it("assembles create and replay responses from the persisted goal.received event", async () => {
    const store = mockStore();
    const port = createGoalEventStorePort(store);
    const input = { draft: {} as never, artifacts: [] };

    const created = await port.createGoal(input, { max_active: 1 });
    expect(created.goal).toEqual({
      id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV", state: "classify", outcome: null, stop_reason: null,
      target, budget, spent,
    });
    expect(Object.keys(created.goal).sort()).toEqual([...publicKeys].sort());

    vi.mocked(store.createGoal).mockResolvedValueOnce({
      created: false,
      goal: { id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV", state: "working", outcome: null, stop_reason: null, spent: { tokens: 1, agent_turns: 0, worker_runs: 0, wall_clock_s: 1 } },
      events: [received],
    });
    const replay = await port.createGoal(input, { max_active: 1 });
    expect(replay.created).toBe(false);
    expect(replay.goal.target).toEqual(target);
    expect(replay.goal.budget).toEqual(budget);
    expect(Object.keys(replay.goal).sort()).toEqual([...publicKeys].sort());
  });

  it("projects GET from persisted public fields and omits C2 internals", async () => {
    const port = createGoalEventStorePort(mockStore());
    const goal = await port.getGoal("g_01ARZ3NDEKTSV4RRFFQ69G5FAV");
    expect(goal).toEqual({
      id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV", state: "working", outcome: null, stop_reason: null,
      target, budget, spent: { tokens: 1, agent_turns: 0, worker_runs: 0, wall_clock_s: 1 },
    });
    expect(Object.keys(goal ?? {}).sort()).toEqual([...publicKeys].sort());
  });

  it("fails closed when persisted root metadata is absent", async () => {
    const port = createGoalEventStorePort(mockStore({
      createGoal: vi.fn(async () => ({
        created: true,
        goal: { id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV", state: "classify", outcome: null, stop_reason: null, spent },
        events: [],
      })),
    }));
    await expect(port.createGoal({ draft: {} as never, artifacts: [] }, { max_active: 1 }))
      .rejects.toMatchObject({ code: "not_ready" });
  });
});
