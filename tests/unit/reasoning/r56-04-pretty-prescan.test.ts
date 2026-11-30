import { afterEach, describe, expect, it, vi } from "vitest";
import {
  StoreUnavailableError,
  createStoreGoalView,
  type EventEnvelope,
  type EventStorePort,
} from "../../../src/reasoning/index.js";

const GOAL = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const EV_A = "e_01ARZ3NDEKTSV4RRFFQ69G5FE1";
const EVENT_PTR = `event:${EV_A}`;
const MARKER = "R56_04_PRESCAN_CANARY";

afterEach(() => {
  vi.restoreAllMocks();
});

function receivedEvent(): EventEnvelope {
  return {
    event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    tenant_id: "default",
    goal_id: GOAL,
    goal_seq: 1,
    ts: "2026-11-30T00:00:00.000Z",
    type: "goal.received",
    v: 1,
    actor: "trigger",
    payload: {
      objective: "o",
      target: { origin: "fixture", fixture: "fix-math", scenario: "s1", allowed_scope: ["src/**"] },
      evidence: [],
      budget: { max_tokens: 50000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
    },
  };
}

function storedEvent(payload: Record<string, unknown>): EventEnvelope {
  return {
    event_id: EV_A,
    tenant_id: "default",
    goal_id: GOAL,
    goal_seq: 2,
    ts: "2026-11-30T00:00:01.000Z",
    type: "worker.output",
    v: 1,
    actor: "worker:mock",
    payload,
  };
}

function viewWithEvent(payload: Record<string, unknown>): ReturnType<typeof createStoreGoalView> {
  const events: EventStorePort = {
    async listByGoal() {
      return [receivedEvent(), storedEvent(payload)];
    },
  };
  return createStoreGoalView({
    events,
    artifacts: {
      async getArtifact() {
        return null;
      },
    },
    tenant_id: "default",
  });
}

function fullEventStringifyCalls(spy: ReturnType<typeof vi.spyOn>): number {
  return spy.mock.calls.filter(
    (call) =>
      typeof call[0] === "object" &&
      call[0] !== null &&
      "payload" in (call[0] as Record<string, unknown>),
  ).length;
}

describe("R56-04: bound the indented 2 MiB projection before full JSON.stringify materialization", () => {
  it("compact JSON < 2 MiB but indented JSON > 2 MiB rejects before any full stringify", async () => {
    // 200k empty objects nested 5 deep: compact ~0.6 MiB, but 2-space pretty printing adds
    // ~10 bytes of indentation/newline per object, pushing the indented body well past 2 MiB.
    let nested: unknown = Array.from({ length: 200_000 }, () => ({}));
    for (let i = 0; i < 4; i += 1) nested = [nested];
    const payload = { deep: nested as unknown[] };
    expect(JSON.stringify(payload).length, "compact body must be under 2 MiB").toBeLessThan(
      2 * 1024 * 1024,
    );
    expect(
      JSON.stringify(payload, null, 2).length,
      "indented body must exceed 2 MiB",
    ).toBeGreaterThan(2 * 1024 * 1024);

    const stringifySpy = vi.spyOn(JSON, "stringify");
    const goalView = viewWithEvent(payload);
    const startedAt = performance.now();
    let caught: unknown = null;
    try {
      caught = await goalView.readPointer(GOAL, EVENT_PTR, new AbortController().signal);
    } catch (err) {
      caught = err;
    }
    const elapsed = performance.now() - startedAt;
    expect(caught, "indented oversize must fail closed at the store entry").toBeInstanceOf(
      StoreUnavailableError,
    );
    expect(elapsed, "indented oversize must be rejected promptly").toBeLessThan(1_000);
    expect(
      fullEventStringifyCalls(stringifySpy),
      "0 full JSON.stringify(..., null, 2) materializations of the indented oversize event",
    ).toBe(0);
    expect(String(caught).includes(MARKER)).toBe(false);
  });

  it("a wide object is width/node-checked incrementally before Object.entries copies it", async () => {
    const wide: Record<string, number> = {};
    for (let i = 0; i < 300_000; i += 1) wide[`k${i}`] = i;
    const payload = { wide };

    const entriesSpy = vi.spyOn(Object, "entries");
    const stringifySpy = vi.spyOn(JSON, "stringify");
    const goalView = viewWithEvent(payload);
    let caught: unknown = null;
    try {
      caught = await goalView.readPointer(GOAL, EVENT_PTR, new AbortController().signal);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(StoreUnavailableError);
    const wideEntriesCalls = entriesSpy.mock.calls.filter((call) => call[0] === wide).length;
    expect(
      wideEntriesCalls,
      "the oversize wide object must be bounded before Object.entries materializes its entries",
    ).toBe(0);
    expect(fullEventStringifyCalls(stringifySpy), "0 full event stringify").toBe(0);
  });

  it("control: a modest nested object still reads through the store entry", async () => {
    const goalView = viewWithEvent({ a: { b: [1, 2, 3] }, note: `${MARKER}-small` });
    const content = await goalView.readPointer(GOAL, EVENT_PTR, new AbortController().signal);
    expect(content).not.toBeNull();
    expect(content?.source).toBe("event");
    const parsed = JSON.parse((content?.lines ?? []).join("\n")) as {
      payload?: { a?: { b?: number[] }; note?: string };
    };
    expect(parsed.payload?.a?.b).toEqual([1, 2, 3]);
    expect(parsed.payload?.note).toBe(`${MARKER}-small`);
  });
});
