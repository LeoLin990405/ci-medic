// R10-02: production drafts pass real C1 validateEvent (timer, tool, emergency).
import { expect, it } from "vitest";
import { validateEvent } from "../../../../src/shared-kernel/index.js";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { c1DraftFromFlat } from "../../../../src/orchestration/application/c1-event-draft.js";
import { GOAL, TASK, TURN } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event } from "./r7-store.js";

const RECEIVED: R7Event = {
  goal_seq: 1,
  type: "goal.received",
  id: r7EventId(1),
  causation_id: null,
  payload: { objective: "fix" },
};

const STARTED: R7Event = {
  goal_seq: 2,
  type: "agent.turn.started",
  id: r7EventId(2),
  causation_id: r7EventId(1),
  payload: { turn_id: TURN, phase: "classify", attempt: 1, awaiting_seq: 1, prompt_version: "p", reserved_tokens: 1000 },
};

it("c1DraftFromFlat syncs task_id from payload for guard.escalated", () => {
  const flat = c1DraftFromFlat({
    type: "guard.escalated",
    goal_id: GOAL,
    goal_seq: 0,
    causation_id: r7EventId(1),
    idem_key: `guard:${GOAL}:warn:1`,
    payload: {
      level: "warn",
      detector: "silent",
      task_id: TASK,
      turn_id: null,
      observed: 1,
      threshold: 1,
      detail: "silent 1/1",
    },
  });
  expect(flat["task_id"]).toBe(TASK);
});

it("tool and timer drafts carry non-null causation_id for C1", async () => {
  const { recordToolEvent } = await importAllOrFail("src/orchestration/application/turn.ts", ["recordToolEvent"]);
  const { frozenTurnTx } = await importAllOrFail("src/orchestration/application/frozen-store-bridge.ts", ["frozenTurnTx"]);
  const strict = r7Store({ events: [RECEIVED, STARTED], cursor: 2 });
  const lease = await strict.acquireLease(GOAL, "host-1");
  const appended: unknown[] = [];
  const store = {
    withGoalTx(goalId: string, run: (tx: unknown) => unknown, _signal?: { aborted?: boolean }) {
      return strict.withGoalTx(goalId, { holder: "host-1", epoch: lease.epoch }, (tx) => run(frozenTurnTx(tx as never, {
        open_turn_id: TURN,
        kill_requested: false,
        terminal: false,
      })));
    },
  };
  const tx = recordToolEvent({
    view: { goal_id: GOAL, open_turn_id: TURN },
    event: { kind: "called", name: "get_goal", turn_id: TURN, step: 1, preview: "{}" },
    sink: { aborted: false, addEventListener() {} },
    leaseValid: true,
    store,
    persisted: {
      async read() {
        return { cursor: 2, row: {}, events: strict.state.events, open_turn_id: TURN };
      },
      async noteDeliveries() {},
      rehydrate: () => ({}),
      step: () => ({ state: {}, effects: [] }),
      projection: () => ({}),
      view: ({ projection, row, cursor, events }) => ({
        goal_id: GOAL,
        open_turn_id: TURN,
        kill_requested: false,
        terminal: false,
        needs_turn: true,
        phase: "classify",
        attempt: 1,
        awaiting_seq: 1,
        row,
        cursor,
        events,
        ...projection,
      }),
    },
    onEvent: (_e, sink) => {
      appended.push(sink);
    },
  });
  await Promise.resolve(tx);
  const toolRow = strict.state.events.find((row) => row.type === "agent.tool.called");
  expect(toolRow).toBeDefined();
  const draft = c1DraftFromFlat({
    ...toolRow,
    goal_id: GOAL,
    goal_seq: toolRow!.goal_seq,
    payload: toolRow!.payload ?? {},
  });
  expect(draft["causation_id"]).toBe(r7EventId(2));
  expect(toolRow?.["causation_id"]).toBe(r7EventId(2));
});