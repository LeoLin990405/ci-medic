import { describe, expect, it } from "vitest";
import {
  StoreUnavailableError,
  createStoreGoalView,
  createStoreTurnIndex,
  executeReadOnlyTool,
  type EventEnvelope,
  type Logger,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TASK_1 = "t_01ARZ3NDEKTSV4RRFFQ69G5FA1";
const EVENT_1 = "e_01ARZ3NDEKTSV4RRFFQ69G5E01";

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

function hexSha(index: number): string {
  return index.toString(16).padStart(64, "a");
}

function makeEventId(seq: number): string {
  const suffix = seq.toString(36).toUpperCase().replace(/I/g, "X").replace(/L/g, "Y").replace(/O/g, "Z").replace(/U/g, "W").padStart(6, "0");
  return `e_01ARZ3NDEKTSV4RRFFQ6${suffix}`;
}

describe("R3-07 (A2#5): get_task_result enforces 16 KiB UTF-8 hard cap while preserving untrusted summary block", () => {
  it("bounds 250 worker.output artifact pointers within <= 16,384 UTF-8 bytes and keeps intact <untrusted source='task_result'> summary", async () => {
    const events: EventEnvelope[] = [
      {
        event_id: EVENT_1,
        tenant_id: "default",
        goal_id: GOAL_A,
        goal_seq: 1,
        ts: "2026-11-28T00:00:00.000Z",
        type: "goal.received",
        v: 1,
        actor: "orchestrator",
        payload: {
          objective: "fix math",
          target: { origin: "fixture", fixture: "shop", scenario: "s1", allowed_scope: ["src/**"] },
          evidence: [],
          budget: { max_tokens: 50000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 300 },
        },
      },
      {
        event_id: makeEventId(2),
        tenant_id: "default",
        goal_id: GOAL_A,
        goal_seq: 2,
        ts: "2026-11-28T00:00:01.000Z",
        type: "task.created",
        v: 1,
        actor: "orchestrator",
        task_id: TASK_1,
        payload: { task_id: TASK_1, role: "worker", step_id: "s1" },
      },
    ];

    for (let i = 0; i < 250; i += 1) {
      const seq = i + 3;
      events.push({
        event_id: makeEventId(seq),
        tenant_id: "default",
        goal_id: GOAL_A,
        goal_seq: seq,
        ts: "2026-11-28T00:00:02.000Z",
        type: "worker.output",
        v: 1,
        actor: "worker",
        task_id: TASK_1,
        payload: { task_id: TASK_1, artifact: `artifact:${hexSha(i)}` },
      });
    }

    events.push({
      event_id: makeEventId(253),
      tenant_id: "default",
      goal_id: GOAL_A,
      goal_seq: 253,
      ts: "2026-11-28T00:00:03.000Z",
      type: "worker.exited",
      v: 1,
      actor: "worker",
      task_id: TASK_1,
      payload: {
        task_id: TASK_1,
        reason: "exited",
        exit_code: 0,
        summary: "fixed bug cleanly in math.ts with all tests passing",
      },
    });

    const goalView = createStoreGoalView({
      events: {
        async listByGoal() {
          return events;
        },
      },
      artifacts: { async getArtifact() { return null; } },
      tenant_id: "default",
    });

    const res = await executeReadOnlyTool(
      "get_task_result",
      { task_id: TASK_1 },
      { goal_id: GOAL_A, goalView, known: [], logger: makeLogger() },
      new AbortController().signal,
    );

    expect(res.ok).toBe(true);
    expect(Buffer.byteLength(res.content, "utf8")).toBeLessThanOrEqual(16384);

    const newlineIdx = res.content.indexOf("\n");
    expect(newlineIdx).toBeGreaterThan(0);
    const structuralJson = JSON.parse(res.content.slice(0, newlineIdx)) as {
      task_id: string;
      worker_output_artifacts: string[];
      worker_output_artifacts_truncated?: number;
    };
    expect(structuralJson.task_id).toBe(TASK_1);
    expect(Array.isArray(structuralJson.worker_output_artifacts)).toBe(true);
    expect(structuralJson.worker_output_artifacts.length).toBeLessThan(250);
    expect(structuralJson.worker_output_artifacts_truncated).toBe(
      250 - structuralJson.worker_output_artifacts.length,
    );

    const untrustedBlock = res.content.slice(newlineIdx + 1);
    expect(untrustedBlock).toContain(`<untrusted source="task_result" id="${TASK_1}">`);
    expect(untrustedBlock).toContain("summary: fixed bug cleanly in math.ts with all tests passing");
    expect(untrustedBlock.endsWith("</untrusted>")).toBe(true);
  });
});

describe("R3-07 (A1 Imp #2): store-view fails closed on events missing tenant_id (no silent backfill)", () => {
  it("drops events with missing or empty tenant_id across GoalView and TurnIndexReader", async () => {
    const missingTenantEvents = [
      {
        event_id: EVENT_1,
        // tenant_id intentionally omitted
        goal_id: GOAL_A,
        goal_seq: 1,
        ts: "2026-11-28T00:00:00.000Z",
        type: "goal.received",
        v: 1,
        actor: "orchestrator",
        payload: {
          objective: "secret cross-tenant goal",
          target: { origin: "fixture", fixture: "shop", scenario: "s1", allowed_scope: ["src/**"] },
          evidence: [],
          budget: { max_tokens: 50000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 300 },
        },
      } as unknown as EventEnvelope,
      {
        event_id: makeEventId(2),
        tenant_id: "",
        goal_id: GOAL_A,
        goal_seq: 2,
        ts: "2026-11-28T00:00:01.000Z",
        type: "agent.turn.started",
        v: 1,
        actor: "orchestrator",
        payload: { phase: "classify", turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5FA1" },
      },
    ];

    const goalView = createStoreGoalView({
      events: {
        async listByGoal() {
          return missingTenantEvents;
        },
        async getBySeq() {
          return missingTenantEvents[0]!;
        },
      },
      artifacts: { async getArtifact() { return null; } },
      tenant_id: "tenant-a",
    });

    const sig = new AbortController().signal;
    expect(await goalView.listEvents(GOAL_A, sig)).toEqual([]);
    await expect(goalView.getGoal(GOAL_A, sig)).rejects.toThrow(StoreUnavailableError);
    expect(await goalView.readEvent(GOAL_A, 1, sig)).toBeNull();
    expect(await goalView.readPointer(GOAL_A, `event:${EVENT_1}`, sig)).toBeNull();

    const turnIndex = createStoreTurnIndex({
      events: {
        async listByGoal() {
          return missingTenantEvents;
        },
      },
      tenant_id: "tenant-a",
    });
    await expect(turnIndex.targetOf(GOAL_A, sig)).rejects.toThrow(StoreUnavailableError);
    expect(
      await turnIndex.countTurnsStartedBefore(GOAL_A, "classify", "turn_01ARZ3NDEKTSV4RRFFQ69G5FA2", sig),
    ).toBe(0);
  });
});
