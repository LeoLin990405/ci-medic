// R9c-04: turn.inprocess_poll, task ctx, lease, cancel, deadline.
import { expect, it } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { GOAL, OUTBOX, TASK, TURN } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event } from "./r7-store.js";
import { buildTaskContext } from "../../../../src/orchestration/application/live-host-ports.js";

const event = (goalSeq: number, type: string, payload: Record<string, unknown> = {}): R7Event => ({
  goal_seq: goalSeq,
  type,
  id: r7EventId(goalSeq),
  causation_id: goalSeq === 1 ? null : r7EventId(goalSeq - 1),
  payload,
});

const RECEIVED = event(1, "goal.received", {
  objective: "fix",
  budget: { max_tokens: 100_000, max_agent_turns: 4, max_worker_runs: 2, max_wall_clock_s: 600 },
  limits_snapshot: { turn_timeout_ms: 400 },
});

const POLICY_ALLOWED: R7Event = event(2, "policy.allowed", {
  decision_event_id: r7EventId(1),
  turn_id: TURN,
  tool: "classify",
  flags: ["small"],
});

it("kill poll in the live turn path hits turn.inprocess_poll", async () => {
  const pauses: string[] = [];
  const { observeTurnKill } = await importAllOrFail("src/orchestration/application/turn.ts", ["observeTurnKill"]);
  const signal = { aborted: false, reason: undefined as string | undefined };
  await observeTurnKill(
    { kill_requested: false },
    signal,
    {
      async pause(point: string) {
        pauses.push(point);
      },
    },
  );
  expect(pauses).toContain("turn.inprocess_poll");
  await observeTurnKill(
    { kill_requested: true },
    signal,
    {
      async pause(point: string) {
        pauses.push(point);
      },
    },
  );
  expect(signal).toMatchObject({ aborted: true, reason: "kill" });
});

it("buildTaskContext reports dead start_worker without worker.started", async () => {
  const store = r7Store({
    events: [
      RECEIVED,
      event(2, "task.created", { task_id: TASK, role: "worker", workspace_ref: "ws/x" }),
      event(3, "outbox.enqueued", { task_id: TASK, kind: "start_worker", outbox_id: OUTBOX }),
    ],
    cursor: 2,
  });
  store.getCommand = (outboxId: string) => (outboxId === OUTBOX
    ? {
        outbox_id: OUTBOX,
        task_id: TASK,
        state: "dead",
        spawn_intent_at: "2026-11-28T12:00:00.000Z",
        spawn_host: "host-a",
      }
    : null);
  store.getTask = () => ({ task_id: TASK, goal_id: GOAL, role: "worker" });
  const ctx = await buildTaskContext(store, TASK);
  expect(ctx).toMatchObject({
    outbox_id: OUTBOX,
    command_status: "dead",
    spawn_intent_at: "2026-11-28T12:00:00.000Z",
    spawn_host: "host-a",
    worker_started: false,
  });
  expect(ctx?.["start_command"]).toMatchObject({ outbox_id: OUTBOX, state: "dead" });
});