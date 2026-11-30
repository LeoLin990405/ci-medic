// C3-SM-10a (specs/state-machine.md): every draft and command of C3-SM-03a and C3-WALK-01a
import { expect, it } from "vitest";
import { errorText, validateEvent } from "../../helpers/sut.js";
import { GoalRun, artifact } from "../../helpers/c3/run.js";
import { commandKind, enqueues, variantOf } from "../../helpers/c3/effects.js";
import { validateCommand } from "../../helpers/c3/sut.js";
import { S } from "./cases/common.js";
import { TRANSITION_CASES } from "./cases/transitions.cases.js";
import { WALK_CASES } from "./cases/walkthrough.cases.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

it(`Scenario: ${S.SM10A}`, async () => {
  const runs: Array<{ label: string; run: GoalRun }> = [];
  for (const c of TRANSITION_CASES) {
    const run = c.empty ? await GoalRun.empty(c.runOpts) : await GoalRun.start(c.runOpts);
    await c.given?.(run);
    c.when(run);
    runs.push({ label: `C3-SM-03a [${c.row}]`, run });
  }
  for (const c of WALK_CASES) {
    const run = await GoalRun.start(c.runOpts);
    c.flow(run);
    runs.push({ label: `C3-WALK-01a [${c.row}]`, run });
  }
  const mockPointer = artifact(77);
  const mock = await GoalRun.start({ mock_output: mockPointer });
  expect(mock.events[0].payload.mock_output).toBe(mockPointer);
  mock.toWorking();
  runs.push({ label: "mock scenario", run: mock });

  let draftCount = 0;
  let commandCount = 0;
  const types = new Set<string>();
  for (const { label, run } of runs) {
    for (const env of run.draftEnvelopes()) {
      const where = `${label}: ${env.type} (goal_seq ${env.goal_seq})`;
      // complete EventDraft: v, actor, task_id, causation_id = triggering event id, idem_key, full payload
      expect(env.v, where).toBe(1);
      expect(env.actor, where).toBe("host");
      expect("task_id" in env, `${where}: task_id present`).toBe(true);
      expect(env.causation_id, `${where}: causation`).toMatch(/^e_[0-9A-HJKMNP-TV-Z]{26}$/);
      expect(run.events.some((e: Any) => e.id === env.causation_id), `${where}: the causing event is in the log`).toBe(true);
      expect(env.idem_key, `${where}: idem_key <triggering event id>:<type>[:<n>]`).toMatch(new RegExp(`^${env.causation_id}:[a-z._]+(:\\d+)?$`));
      const v = await validateEvent(env);
      expect(v.ok, `${where}: C1 validator — ${errorText(v)}`).toBe(true);
      draftCount++;
      types.add(env.type);
    }
    for (const e of run.allEffects()) {
      if (variantOf(e) !== "enqueue") continue;
      const kind = commandKind(e) as "start_worker" | "stop_worker" | "run_review";
      const where = `${label}: ${e.idem_key}`;
      expect(["start_worker", "stop_worker", "run_review"]).toContain(kind);
      const v = await validateCommand(kind, e.payload);
      expect(v.ok, `${where}: C1 validator — ${errorText(v)}`).toBe(true);
      expect(e.payload.task_id, `${where}: payload carries the task`).toBe(e.task_id ?? e.payload.task_id);
      commandCount++;
    }
    for (const start of enqueues(run.allEffects(), "start_worker")) {
      expect(start.payload.mock_output, `${label}: start_worker.mock_output`).toBe(run === mock ? mockPointer : null);
    }
  }
  // the walks and the transition rows together produce every draft kind C3-SM-10 lists
  for (const type of ["goal.stopped", "goal.finished", "budget.exhausted", "agent.turn.failed", "task.created"]) {
    expect(types.has(type), `a ${type} draft was emitted`).toBe(true);
  }
  expect(draftCount).toBeGreaterThan(80);
  expect(commandCount).toBeGreaterThan(30);
}, 120_000);
