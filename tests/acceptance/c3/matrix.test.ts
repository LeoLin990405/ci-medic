// C3-SM-03b (specs/state-machine.md): 10 phases × 18 events against the hand-written matrix
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { summarizeAll, variantOf } from "../../helpers/c3/effects.js";
import { goalId, taskIdFrom, turnId } from "../../helpers/c3/ids.js";
import { GoalRun, deepEffects, type StepRecord } from "../../helpers/c3/run.js";
import { DEPS, loadMachine } from "../../helpers/c3/sut.js";
import { S } from "./cases/common.js";
import { FIXTURES, FIXTURE_OPTS, FIXTURE_PHASE } from "./cases/fixtures.js";
import { EVENTS, MATRIX_EVENTS, anyEvent, type MatrixCell } from "./cases/matrix.events.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const PHASES = ["classify", "plan", "dispatch", "working", "reviewing", "recover", "final_review", "finalize", "finished", "stopped"];
const DRIVING = ["policy.allowed", "policy.rejected", "agent.turn.failed", "worker.exited", "task.evidence", "review.passed", "review.rejected", "timer.fired", "budget.exhausted", "operator.kill", "outbox.dead", "guard.escalated", "goal.stopped"];
const RECORDING = ["agent.turn.started", "agent.decision", "worker.started", "review.started"];
const MATRIX_EVENTS_18 = ["goal.received", ...DRIVING, ...RECORDING];
/** Transition rows the matrix reaches (rows 1–2 start from the initial phase, which is not one of the ten; 14, 22, 32, 39, 47 need a decision-phase replan, a third counted abort, a `terminating` marker, a corrupted plan or an in-flight stop, which the matrix's fixtures do not carry — they are covered row by row by C3-SM-03a). */
const ROWS_REACHED = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 17, 18, 19, 20, 21, 23, 25, 26, 27, 28, 29, 30, 31, 33, 34, 35, 36, 37, 38, 40, 41, 42, 43, 44, 45, 46, 48, 49, 50, 51, 52, 53, 54, 55];

it(`Scenario: ${S.SM03B}`, async () => {
  const machine = await loadMachine(); // the system under test, once (missing module on the baseline)
  const matrix = JSON.parse(readFileSync(new URL("../../helpers/c3/matrix.expected.json", import.meta.url), "utf8")) as { _source: string; cells: MatrixCell[] };
  expect(matrix._source).toContain("人工编写");
  const cells = matrix.cells;
  const failures: string[] = [];
  let checked = 0;

  // 1. every cell against the system under test
  for (const [i, cell] of cells.entries()) {
    const label = `[${i}] ${cell.fixture} × ${cell.event} (${cell.as}) → row ${cell.row}`;
    try {
      const run = new GoalRun(machine, DEPS, goalId(i + 1));
      run.receive(FIXTURE_OPTS[cell.fixture]);
      FIXTURES[cell.fixture](run);
      expect(run.phase(), `${label}: fixture phase`).toBe(FIXTURE_PHASE[cell.fixture]);
      const before = { t: run.workerOrder.at(-1), t0: run.workerOrder[0], r: run.reviewOrder.at(-1), T: run.turn?.id, tseq: run.awaiting?.awaiting_seq };
      const terminal = cell.fixture === "finished" || cell.fixture === "stopped";
      const rec: StepRecord = terminal ? anyEvent(run, cell.event, i) : EVENTS[cell.event]?.[cell.as]?.(run, cell);
      if (!rec) throw new Error(`no builder for ${cell.event}/${cell.as}`);
      const got = summarizeAll(deepEffects(rec));
      const want = cell.effects.map((line) => substitute(line, run, rec, before));
      if (JSON.stringify(got) !== JSON.stringify(want)) failures.push(`${label}: effects\n    want ${JSON.stringify(want)}\n    got  ${JSON.stringify(got)}`);
      if (run.phase() !== cell.phase) failures.push(`${label}: phase want ${cell.phase}, got ${run.phase()}`);
      const stopped = deepEffects(rec).find((e: Any) => variantOf(e) === "emit" && e.draft?.type === "goal.stopped")?.draft;
      if (cell.stop) {
        if (stopped && stopped.payload.reason !== cell.stop) failures.push(`${label}: stop reason want ${cell.stop}, got ${stopped.payload.reason}`);
        if (run.proj()?.stop_reason !== cell.stop) failures.push(`${label}: projection.stop_reason want ${cell.stop}, got ${run.proj()?.stop_reason}`);
        if (cell.summary && stopped && !String(stopped.payload.summary).includes(cell.summary)) failures.push(`${label}: summary lacks ${cell.summary}: ${stopped.payload.summary}`);
        if (cell.row !== 3 && !stopped) failures.push(`${label}: no goal.stopped draft emitted`);
        if (cell.row === 3 && stopped) failures.push(`${label}: row 3 must not emit goal.stopped`);
      } else if (stopped) {
        failures.push(`${label}: unexpected goal.stopped (${stopped.payload.reason})`);
      }
      checked++;
    } catch (e) {
      failures.push(`${label}: threw ${String(e)}`);
    }
  }

  // 2. shape of the matrix itself: the 18 events, every phase × event, known fixtures and branches
  const shape: string[] = [];
  if (JSON.stringify([...MATRIX_EVENTS].sort()) !== JSON.stringify([...MATRIX_EVENTS_18].sort())) shape.push(`events ${MATRIX_EVENTS.join(",")}`);
  for (const phase of PHASES) for (const event of MATRIX_EVENTS_18) {
    if (!cells.some((c) => FIXTURE_PHASE[c.fixture] === phase && c.event === event)) shape.push(`no cell for ${phase} × ${event}`);
  }
  for (const c of cells) {
    if (typeof FIXTURES[c.fixture] !== "function") shape.push(`unknown fixture ${c.fixture}`);
    if (typeof EVENTS[c.event]?.[c.as] !== "function") shape.push(`unknown branch ${c.event}/${c.as}`);
  }
  if (JSON.stringify([...new Set(cells.map((c) => c.row))].sort((a, b) => a - b)) !== JSON.stringify(ROWS_REACHED)) shape.push("rows reached differ");
  expect(shape, "matrix shape").toEqual([]);
  expect(failures, `${failures.length} of ${cells.length} matrix cells disagree`).toEqual([]);
  expect(checked, "every cell was stepped").toBe(cells.length);
}, 120_000);

function substitute(line: string, run: GoalRun, rec: StepRecord, before: Any): string {
  const seq2 = rec.cascade[0]?.event?.goal_seq;
  return line
    .replaceAll("<seq2>", String(seq2))
    .replaceAll("<seq>", String(rec.event.goal_seq))
    .replaceAll("<new_turn>", String(rec.event.payload?.turn_id))
    .replaceAll("<TSEQ>", String(before.tseq))
    .replaceAll("<T1>", turnId(1))
    .replaceAll("<T>", String(before.T))
    .replaceAll("<new>", taskIdFrom(rec.event.id))
    .replaceAll("<t0>", String(before.t0))
    .replaceAll("<t>", String(before.t))
    .replaceAll("<r>", String(before.r))
    .replaceAll("<turnms>", String(run.limits.turn_timeout_ms))
    .replaceAll("<workerms>", String(run.limits.worker_timeout_ms))
    .replaceAll("<reviewms>", String(run.limits.review_timeout_ms))
    .replaceAll("<wall>", String(run.budget.max_wall_clock_s * 1000));
}
