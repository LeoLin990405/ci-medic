import { describe, expect, it } from "vitest";
import { validateEvent } from "../../../src/shared-kernel/index.js";
import { EVENT_PAYLOAD } from "../../helpers/builders.js";
import {
  createStoreGoalView,
  type EventStorePort,
} from "../../../src/reasoning/index.js";

const GOAL = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const EV_RECV = "e_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const EV_OUT = "e_01ARZ3NDEKTSV4RRFFQ69G5FE1";
const TASK = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OUT_PTR = `event:${EV_OUT}`;
const OUT_TEXT = "R56_01_CANONICAL_OUTPUT_MARKER";
const OUT_IDEM = "r56-01-idem-key";
const OUT_PSHA = "c".repeat(64);
const OUT_PREV = "d".repeat(64);
const OUT_HASH = "e".repeat(64);

/**
 * Independent replica of the frozen canonical C1 envelope (envelope.v1.schema.json). It carries
 * the required canonical `id`/`idem_key`/`payload_sha256`/`prev_hash`/`hash` and nullable
 * `task_id`/`causation_id`, and deliberately NO `event_id`. Assigning a port that returns this
 * shape to `EventStorePort` with zero casts is the TypeScript assignability proof for R56-01.
 */
interface FrozenC1Envelope {
  id: string;
  tenant_id: string;
  goal_id: string;
  goal_seq: number;
  ts: string;
  type: string;
  v: number;
  actor: string;
  task_id: string | null;
  causation_id: string | null;
  idem_key: string;
  payload_sha256: string;
  payload: Record<string, unknown>;
  prev_hash: string;
  hash: string;
}

function canonicalGoalReceived(): FrozenC1Envelope {
  return {
    id: EV_RECV,
    tenant_id: "default",
    goal_id: GOAL,
    goal_seq: 1,
    ts: "2026-11-30T00:00:00.000Z",
    type: "goal.received",
    v: 1,
    actor: "trigger",
    task_id: null,
    causation_id: null,
    idem_key: "goal.received:goal",
    payload_sha256: "a".repeat(64),
    payload: EVENT_PAYLOAD["goal.received"]() as Record<string, unknown>,
    prev_hash: "b".repeat(64),
    hash: "a".repeat(64),
  };
}

function canonicalWorkerOutput(): FrozenC1Envelope {
  return {
    id: EV_OUT,
    tenant_id: "default",
    goal_id: GOAL,
    goal_seq: 2,
    ts: "2026-11-30T00:00:01.000Z",
    type: "worker.output",
    v: 1,
    actor: "worker:mock",
    task_id: TASK,
    causation_id: EV_RECV,
    idem_key: OUT_IDEM,
    payload_sha256: OUT_PSHA,
    payload: {
      task_id: TASK,
      line_no: 1,
      stream: "stdout",
      text: OUT_TEXT,
      truncated: false,
      tool_signature: null,
    },
    prev_hash: OUT_PREV,
    hash: OUT_HASH,
  };
}

// Cast-free minimal C2 ports: each frozen read method returns the canonical C1 shape directly.
const snapshotPort: EventStorePort = {
  async readSnapshot() {
    return { events: [canonicalGoalReceived(), canonicalWorkerOutput()] };
  },
};
const listPort: EventStorePort = {
  async listByGoal() {
    return [canonicalGoalReceived(), canonicalWorkerOutput()];
  },
};
const eventsPort: EventStorePort = {
  async readEvents() {
    return { events: [canonicalGoalReceived(), canonicalWorkerOutput()] };
  },
};
const seqPort: EventStorePort = {
  async getBySeq(_tenant, _goal, seq) {
    return seq === 2 ? canonicalWorkerOutput() : canonicalGoalReceived();
  },
};

const artifacts = {
  async getArtifact() {
    return null;
  },
};

function viewWith(events: EventStorePort): ReturnType<typeof createStoreGoalView> {
  return createStoreGoalView({ events, artifacts, tenant_id: "default" });
}

async function expectCanonicalProjection(events: EventStorePort): Promise<void> {
  const content = await viewWith(events).readPointer(GOAL, OUT_PTR, new AbortController().signal);
  expect(content).not.toBeNull();
  expect(content?.source).toBe("event");
  const body = JSON.parse((content?.lines ?? []).join("\n")) as Record<string, unknown>;
  expect(body["id"], "canonical C1 id is preserved verbatim").toBe(EV_OUT);
  expect(body["event_id"], "no legacy event_id is added to the canonical projection").toBeUndefined();
  expect(body["idem_key"]).toBe(OUT_IDEM);
  expect(body["payload_sha256"]).toBe(OUT_PSHA);
  expect((body["payload"] as Record<string, unknown>)["text"]).toBe(OUT_TEXT);
  expect(body["prev_hash"], "only prev_hash is stripped").toBeUndefined();
  expect(body["hash"], "only hash is stripped").toBeUndefined();
}

describe("R56-01: C2 read ports accept the canonical C1 EventEnvelope with zero casts", () => {
  it("both canonical fixtures validate against the frozen C1 envelope + payload schemas", () => {
    for (const row of [canonicalGoalReceived(), canonicalWorkerOutput()]) {
      const verdict = validateEvent(row);
      expect(verdict.ok, `schema-valid C1 row required: ${JSON.stringify(verdict)}`).toBe(true);
    }
  });

  it("readSnapshot-backed store projects the canonical id and strips only the chain hashes", async () => {
    await expectCanonicalProjection(snapshotPort);
  });

  it("listByGoal-backed store projects the canonical id and strips only the chain hashes", async () => {
    await expectCanonicalProjection(listPort);
  });

  it("readEvents-backed store projects the canonical id and strips only the chain hashes", async () => {
    await expectCanonicalProjection(eventsPort);
  });

  it("getBySeq fast path normalizes the canonical row without losing its id", async () => {
    const found = await viewWith(seqPort).readEvent(GOAL, 2, new AbortController().signal);
    expect(found).not.toBeNull();
    expect(found?.id, "canonical id survives normalization").toBe(EV_OUT);
    expect(found?.event_id, "internal legacy alias equals the canonical id").toBe(EV_OUT);
    expect(found?.idem_key).toBe(OUT_IDEM);
    expect(found?.payload_sha256).toBe(OUT_PSHA);
  });

  it("a canonical goal.received row still projects a readable GoalSnapshot", async () => {
    const goal = await viewWith(snapshotPort).getGoal(GOAL, new AbortController().signal);
    expect(goal.goal_id).toBe(GOAL);
    expect(goal.tenant_id).toBe("default");
    expect(goal.objective).toBe("Make the failing CI pass again");
    expect(goal.fixture).toBe("shop");
  });
});
