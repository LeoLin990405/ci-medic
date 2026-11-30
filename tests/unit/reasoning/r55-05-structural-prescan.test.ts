import { afterEach, describe, expect, it, vi } from "vitest";
import {
  StoreUnavailableError,
  createStoreGoalView,
  type EventEnvelope,
  type EventStorePort,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const EV_A = "e_01ARZ3NDEKTSV4RRFFQ69G5FE1";
const EVENT_PTR = `event:${EV_A}`;
const MARKER = "STRUCTURAL_PRESCAN_CANARY_R55";

afterEach(() => {
  vi.restoreAllMocks();
});

function receivedEvent(): EventEnvelope {
  return {
    event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    tenant_id: "default",
    goal_id: GOAL_A,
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
    goal_id: GOAL_A,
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

/** Full-event materialization = JSON.stringify called on an object carrying the event payload. */
function fullEventStringifyCalls(spy: ReturnType<typeof vi.spyOn>): number {
  return spy.mock.calls.filter(
    (call) =>
      typeof call[0] === "object" &&
      call[0] !== null &&
      "payload" in (call[0] as Record<string, unknown>),
  ).length;
}

async function expectStructuralRejection(payload: Record<string, unknown>): Promise<void> {
  const stringifySpy = vi.spyOn(JSON, "stringify");
  const goalView = viewWithEvent(payload);
  const startedAt = performance.now();
  let caught: unknown = null;
  try {
    const content = await goalView.readPointer(GOAL_A, EVENT_PTR, new AbortController().signal);
    caught = content;
  } catch (err) {
    caught = err;
  }
  const elapsed = performance.now() - startedAt;
  expect(caught, "low-string structural oversize must fail closed at the store entry").toBeInstanceOf(
    StoreUnavailableError,
  );
  expect(elapsed, "structural oversize must be rejected promptly").toBeLessThan(1_000);
  expect(
    fullEventStringifyCalls(stringifySpy),
    "0 full JSON.stringify materializations of the structural oversize event",
  ).toBe(0);
  expect(String(caught).includes(MARKER), "0 oversize bytes in the error").toBe(false);
}

describe("R55-05: createStoreGoalView bounds structural JSON overhead before array/object expansion", () => {
  it("> 2 MiB array of numbers (few strings) rejects before redaction/JSON.stringify", async () => {
    await expectStructuralRejection({
      nums: Array.from({ length: 1_000_000 }, (_, i) => i),
    });
  });

  it("> 2 MiB array of booleans (no strings) rejects before redaction/JSON.stringify", async () => {
    await expectStructuralRejection({
      flags: Array.from({ length: 1_000_000 }, () => true),
    });
  });

  it("control: a modest number array still reads through the store entry", async () => {
    const goalView = viewWithEvent({ nums: [1, 2, 3], note: `${MARKER}-small` });
    const content = await goalView.readPointer(GOAL_A, EVENT_PTR, new AbortController().signal);
    expect(content).not.toBeNull();
    expect(content?.source).toBe("event");
    const parsed = JSON.parse((content?.lines ?? []).join("\n")) as {
      payload?: { nums?: number[]; note?: string };
    };
    expect(parsed.payload?.nums).toEqual([1, 2, 3]);
    expect(parsed.payload?.note).toBe(`${MARKER}-small`);
  });
});
