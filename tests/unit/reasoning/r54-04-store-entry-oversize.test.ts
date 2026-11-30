import { afterEach, describe, expect, it, vi } from "vitest";
import {
  StoreUnavailableError,
  createStoreGoalView,
  type EventEnvelope,
  type EventStorePort,
} from "../../../src/reasoning/index.js";
import { scanEventLinesWithinBudget } from "../../../src/reasoning/application/ownership.js";

const utf8Probe = vi.hoisted(() => ({ calls: [] as number[] }));

vi.mock("../../../src/reasoning/domain/utf8.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../../src/reasoning/domain/utf8.js")>();
  return {
    ...mod,
    utf8ByteLength: (text: string): number => {
      utf8Probe.calls.push(text.length);
      return mod.utf8ByteLength(text);
    },
  };
});

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const EV_A = "e_01ARZ3NDEKTSV4RRFFQ69G5FE1";
const EVENT_PTR = `event:${EV_A}`;
const MARKER = "STORE_ENTRY_OVERSIZE_CANARY_R54";
const TWO_MIB = 2 * 1024 * 1024;

afterEach(() => {
  vi.restoreAllMocks();
  utf8Probe.calls.length = 0;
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

function oversizePayload(multiline: boolean): Record<string, unknown> {
  return multiline
    ? { rows: Array.from({ length: 30_000 }, (_, i) => `${MARKER}-row-${i}-${"z".repeat(60)}`) }
    : { blob: `${MARKER}-${"x".repeat(8 * 1024 * 1024)}` };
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

async function expectStoreEntryRejection(multiline: boolean): Promise<void> {
  const stringifySpy = vi.spyOn(JSON, "stringify");
  const goalView = viewWithEvent(oversizePayload(multiline));
  const startedAt = performance.now();
  let caught: unknown = null;
  try {
    const content = await goalView.readPointer(GOAL_A, EVENT_PTR, new AbortController().signal);
    caught = content;
  } catch (err) {
    caught = err;
  }
  const elapsed = performance.now() - startedAt;
  expect(caught, "oversize stored event must fail closed at the store entry").toBeInstanceOf(
    StoreUnavailableError,
  );
  expect(elapsed, "oversize stored event must be rejected promptly").toBeLessThan(1_000);
  expect(
    fullEventStringifyCalls(stringifySpy),
    "0 full JSON.stringify materializations of the oversize event",
  ).toBe(0);
  expect(String(caught).includes(MARKER), "0 oversize bytes in the error").toBe(false);
}

describe("R54-04: createStoreGoalView rejects > 2 MiB stored events before redaction/serialization", () => {
  it("single-line 8 MiB stored event rejects without full JSON.stringify materialization", async () => {
    await expectStoreEntryRejection(false);
  });

  it("multi-line > 2 MiB stored event rejects without full JSON.stringify materialization", async () => {
    await expectStoreEntryRejection(true);
  });

  it("control: a small stored event still reads through the store entry", async () => {
    const goalView = viewWithEvent({ note: `${MARKER}-small` });
    const content = await goalView.readPointer(GOAL_A, EVENT_PTR, new AbortController().signal);
    expect(content).not.toBeNull();
    expect(content?.source).toBe("event");
    expect(content?.event_id).toBe(EV_A);
    const parsed = JSON.parse((content?.lines ?? []).join("\n")) as { payload?: { note?: string } };
    expect(parsed.payload?.note).toBe(`${MARKER}-small`);
  });
});

describe("R54-04: scanEventLinesWithinBudget checks line length in O(1) before counting bytes", () => {
  it("a single line whose UTF-16 length already exceeds the budget is oversize without a full byte scan", () => {
    utf8Probe.calls.length = 0;
    const hugeLine = "x".repeat(3 * 1024 * 1024);
    const res = scanEventLinesWithinBudget([hugeLine], new AbortController().signal, TWO_MIB);
    expect(res.oversize).toBe(true);
    expect(
      utf8Probe.calls.filter((len) => len > TWO_MIB).length,
      "0 full utf8ByteLength scans of the oversize line",
    ).toBe(0);
  });

  it("control: in-budget lines still report exact UTF-8 byte totals", () => {
    utf8Probe.calls.length = 0;
    const res = scanEventLinesWithinBudget(["abc", "de"], new AbortController().signal, TWO_MIB);
    expect(res.oversize).toBe(false);
    expect(res.totalBytes).toBe(6);
  });
});
