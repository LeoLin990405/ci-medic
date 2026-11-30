import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createStoreGoalView,
  type EventEnvelope,
  type EventStorePort,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function receivedEvent(evidence: string[]): EventEnvelope {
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
      evidence,
      budget: { max_tokens: 50000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
    },
  };
}

describe("R55-02: createStoreGoalView hashes and decodes a C5-owned byte snapshot", () => {
  it("a storage adapter that reuses/mutates its Uint8Array across decode yields never detaches lines from the verified digest", async () => {
    // > 16 KiB so the cooperative decoder yields between chunks (the mutation window).
    const original = `header-r55-02\n${"payload-r55-".repeat(4000)}\nfooter-r55-02`;
    const originalBytes = Buffer.from(original, "utf8");
    expect(originalBytes.byteLength).toBeGreaterThan(16_384);
    const sha = createHash("sha256").update(originalBytes).digest("hex");
    const pointer = `artifact:${sha}`;
    // The storage adapter owns and later reuses this exact buffer.
    const shared = Buffer.from(originalBytes);
    const events: EventStorePort = {
      async listByGoal() {
        return [receivedEvent([pointer])];
      },
    };
    const goalView = createStoreGoalView({
      events,
      artifacts: {
        async getArtifact() {
          // Land the mutation during the decode yields (AFTER a correct impl's synchronous
          // hash + private copy, but BEFORE a buggy impl finishes decoding the shared buffer).
          setImmediate(() => {
            shared.fill(0x42);
          });
          return shared;
        },
      },
      tenant_id: "default",
    });
    const content = await goalView.readPointer(GOAL_A, pointer, new AbortController().signal);
    expect(content).not.toBeNull();
    expect(content?.sha256, "digest is bound to the verified pre-mutation bytes").toBe(sha);
    expect(content?.artifact_id).toBe(sha);
    expect(content?.lines, "decoded lines come from the private snapshot, not the mutated buffer").toEqual(
      original.split("\n"),
    );
  });

  it("control: a stable buffer still reads and carries the digest of those bytes", async () => {
    const original = "stable-r55-02-line-1\nstable-r55-02-line-2";
    const payload = Buffer.from(original, "utf8");
    const sha = createHash("sha256").update(payload).digest("hex");
    const pointer = `artifact:${sha}`;
    const events: EventStorePort = {
      async listByGoal() {
        return [receivedEvent([pointer])];
      },
    };
    const goalView = createStoreGoalView({
      events,
      artifacts: {
        async getArtifact() {
          return payload;
        },
      },
      tenant_id: "default",
    });
    const content = await goalView.readPointer(GOAL_A, pointer, new AbortController().signal);
    expect(content?.sha256).toBe(sha);
    expect(content?.lines).toEqual(original.split("\n"));
  });
});
