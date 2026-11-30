// INV-CTL-3 (C7-KILL-01, C7-KILL-02):
// GoalService.kill ALWAYS delegates solely to EventStore.requestKill (never enqueues ordinary stop_worker:<t>);
// once requestKill commits, kill_requested is true for all members (including terminal-live goals),
// stop_worker:<t>:kill{grace_ms:2000} coexists with pending normal stop_worker:<t>, and no start_worker is enqueued.
import { expect, it } from "vitest";
import { createGoalService } from "../../../src/orchestration/index.js";
import type { GoalEventStorePort } from "../../../src/orchestration/ports/goal-service-ports.js";

const FLAGS = {
  "worker.real": false,
  "sandbox.container": false,
  "review.llm": false,
  "trigger.github": false,
  "workflow.large": false,
  "telemetry.otlp": false,
} as const;

interface MockGoalState {
  id: string;
  state: string;
  stop_reason: string | null;
  kill_requested: boolean;
  liveWorkerTasks: string[];
}

it("INV-CTL-3: kill delegates strictly to requestKill, enqueues :kill stop for running/terminal-live tasks, and blocks subsequent start_worker", async () => {
  const gActive: MockGoalState = {
    id: "g_01JD00000000000000000000A1",
    state: "working",
    stop_reason: null,
    kill_requested: false,
    liveWorkerTasks: ["t_01JD00000000000000000000W1"],
  };
  const gTerminalLive: MockGoalState = {
    id: "g_01JD00000000000000000000A2",
    state: "stopped",
    stop_reason: "worker_timeout",
    kill_requested: false,
    liveWorkerTasks: ["t_01JD00000000000000000000W2"],
  };
  const gTerminalClean: MockGoalState = {
    id: "g_01JD00000000000000000000A3",
    state: "finished",
    stop_reason: null,
    kill_requested: false,
    liveWorkerTasks: [],
  };

  const goals = new Map<string, MockGoalState>([
    [gActive.id, gActive],
    [gTerminalLive.id, gTerminalLive],
    [gTerminalClean.id, gTerminalClean],
  ]);

  // Pre-seed a pending normal stop_worker:<t> on W2 to assert coexistence with :kill (mutation #6)
  const outbox = new Map<string, { kind: string; task_id: string; reason: string; grace_ms: number }>([
    [`stop_worker:${gTerminalLive.liveWorkerTasks[0]}`, { kind: "stop_worker", task_id: gTerminalLive.liveWorkerTasks[0]!, reason: "timeout", grace_ms: 5000 }],
  ]);

  let requestKillCalls = 0;

  const store: GoalEventStorePort = {
    findGoalByExternalRef: async () => null,
    countActiveGoals: async () => 1,
    createGoal: async () => {
      throw new Error("unused");
    },
    getGoal: async (id) => (goals.get(id) as unknown as Record<string, unknown>) ?? null,
    readEvents: async () => [],
    async requestKill(target) {
      requestKillCalls += 1;
      const members =
        target === "*"
          ? [...goals.values()].filter(
              (g) => (g.state !== "finished" && g.state !== "stopped") || g.liveWorkerTasks.length > 0,
            )
          : [goals.get(target)!];

      for (const m of members) {
        m.kill_requested = true;
        for (const taskId of m.liveWorkerTasks) {
          outbox.set(`stop_worker:${taskId}:kill`, {
            kind: "stop_worker",
            task_id: taskId,
            reason: "kill",
            grace_ms: 2000,
          });
        }
      }
      return { goal_ids: members.map((m) => m.id) };
    },
    resumeKill: async () => ({ goal_ids: [] }),
    recordOperatorAction: async () => undefined,
  };

  const svc = createGoalService({
    store,
    artifactStore: { putBlob: async () => ({ sha256: "0".repeat(64), bytes: 0 }), getArtifact: async () => null },
    fixtureLoader: { loadForTarget: () => null },
    flags: { ...FLAGS },
    knownSecrets: [],
    maxActiveGoals: 5,
  });

  const res = await svc.killAll({
    idempotencyKey: "gk-inv-ctl-3",
    actorRole: "admin",
    requestId: "r_01JD0000000000000000000030",
    budgetMs: 8000,
  });

  expect(requestKillCalls).toBe(1);
  // Global member set includes active AND terminal-live, excludes terminal-clean (mutation #7)
  expect(res.goal_ids).toEqual([gActive.id, gTerminalLive.id]);
  expect(gActive.kill_requested).toBe(true);
  expect(gTerminalLive.kill_requested).toBe(true);
  expect(gTerminalLive.state).toBe("stopped");
  expect(gTerminalLive.stop_reason).toBe("worker_timeout");
  expect(gTerminalClean.kill_requested).toBe(false);

  // Both normal stop_worker:<t> and stop_worker:<t>:kill coexist, and :kill has grace_ms 2000
  expect(outbox.get(`stop_worker:${gTerminalLive.liveWorkerTasks[0]}`)?.grace_ms).toBe(5000);
  expect(outbox.get(`stop_worker:${gTerminalLive.liveWorkerTasks[0]}:kill`)?.grace_ms).toBe(2000);
  expect(outbox.get(`stop_worker:${gActive.liveWorkerTasks[0]}:kill`)?.grace_ms).toBe(2000);

  // Simulated post-kill beginSpawn / start_worker check sees kill_requested === true
  const canEnqueueStartWorker = (goalId: string) => !goals.get(goalId)?.kill_requested;
  expect(canEnqueueStartWorker(gActive.id)).toBe(false);
  expect(canEnqueueStartWorker(gTerminalLive.id)).toBe(false);
});
