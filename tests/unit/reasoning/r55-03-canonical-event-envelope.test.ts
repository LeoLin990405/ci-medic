import { afterEach, describe, expect, it, vi } from "vitest";
import { validateEvent } from "../../../src/shared-kernel/index.js";
import {
  createStoreGoalView,
  executeReadOnlyTool,
  type EventEnvelope,
  type EventStorePort,
  type Logger,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const EV_A = "e_01ARZ3NDEKTSV4RRFFQ69G5FE1";
const TASK_A = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const EVENT_PTR = `event:${EV_A}`;
const IDEM_MARKER = "idem-key-r55-03-marker";
const PSHA_MARKER = "f".repeat(64);
const PAYLOAD_MARKER = "payload-note-r55-03-marker";
const PREV_HASH_MARKER = "a".repeat(64);
const HASH_MARKER = "b".repeat(64);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function makeLogger(): Logger {
  const logger: Logger = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    child() {
      return logger;
    },
    flush: async () => {},
  };
  return logger;
}

/**
 * Local replica of the frozen canonical C1 envelope shape
 * (contracts/events/envelope.v1.schema.json): required `id`, `idem_key`, `payload_sha256`,
 * `prev_hash`, `hash`, nullable `task_id`/`causation_id`, and NO `event_id`. Declaring it here
 * (rather than importing C5's port type) proves structural assignability into the C2 read port
 * with zero casts.
 */
interface CanonicalC1Envelope {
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

/** A genuine, schema-valid C1 envelope: canonical `id`, 64-hex chain hashes, valid worker.output. */
function canonicalC1Event(): CanonicalC1Envelope {
  return {
    id: EV_A,
    tenant_id: "default",
    goal_id: GOAL_A,
    goal_seq: 2,
    ts: "2026-11-30T00:00:01.000Z",
    type: "worker.output",
    v: 1,
    actor: "worker:mock",
    task_id: TASK_A,
    causation_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    idem_key: IDEM_MARKER,
    payload_sha256: PSHA_MARKER,
    payload: {
      task_id: TASK_A,
      line_no: 1,
      stream: "stdout",
      text: PAYLOAD_MARKER,
      truncated: false,
      tool_signature: null,
    },
    prev_hash: PREV_HASH_MARKER,
    hash: HASH_MARKER,
  };
}

function viewWithCanonicalEvent(): ReturnType<typeof createStoreGoalView> {
  const events: EventStorePort = {
    async listByGoal() {
      return [receivedEvent(), canonicalC1Event()];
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

describe("R55-03: event: projection preserves the genuine C1 EventEnvelope fields", () => {
  it("the canonical fixture validates against the frozen C1 envelope + worker.output schemas", () => {
    const verdict = validateEvent(canonicalC1Event());
    expect(verdict.ok, `canonical C1 envelope must be schema-valid: ${JSON.stringify(verdict)}`).toBe(true);
  });

  it("readPointer keeps id/idem_key/payload_sha256/payload and strips ONLY prev_hash and hash", async () => {
    const goalView = viewWithCanonicalEvent();
    const content = await goalView.readPointer(GOAL_A, EVENT_PTR, new AbortController().signal);
    expect(content).not.toBeNull();
    expect(content?.source).toBe("event");
    const body = JSON.parse((content?.lines ?? []).join("\n")) as Record<string, unknown>;
    expect(body["id"], "canonical C1 id is preserved").toBe(EV_A);
    expect(body["event_id"], "no legacy event_id is synthesized onto the canonical projection").toBeUndefined();
    expect(body["idem_key"], "idem_key is preserved").toBe(IDEM_MARKER);
    expect(body["payload_sha256"], "payload_sha256 is preserved").toBe(PSHA_MARKER);
    expect((body["payload"] as Record<string, unknown>)["text"]).toBe(PAYLOAD_MARKER);
    expect(body["v"]).toBe(1);
    expect(body["ts"]).toBe("2026-11-30T00:00:01.000Z");
    expect(body["tenant_id"]).toBe("default");
    expect(body["goal_id"]).toBe(GOAL_A);
    expect(body["goal_seq"]).toBe(2);
    expect(body["type"]).toBe("worker.output");
    expect(body["actor"]).toBe("worker:mock");
    expect(body["prev_hash"], "prev_hash is stripped").toBeUndefined();
    expect(body["hash"], "hash is stripped").toBeUndefined();
  });

  it("read_evidence accepts the canonical-id envelope and emits no chain hashes", async () => {
    const goalView = viewWithCanonicalEvent();
    const ctx = { goal_id: GOAL_A, goalView, known: [], logger: makeLogger() };
    const res = await executeReadOnlyTool(
      "read_evidence",
      { pointer: EVENT_PTR },
      ctx,
      new AbortController().signal,
    );
    expect(res.ok, `read_evidence must accept the canonical C1 envelope: ${res.content}`).toBe(true);
    expect(res.content).toContain(IDEM_MARKER);
    expect(res.content).toContain(PSHA_MARKER);
    expect(res.content).toContain(PAYLOAD_MARKER);
    expect(res.content).not.toContain(PREV_HASH_MARKER);
    expect(res.content).not.toContain(HASH_MARKER);
    expect(res.content).not.toContain("prev_hash");
  });
});
