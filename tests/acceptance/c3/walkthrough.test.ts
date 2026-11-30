// C3-WALK-01a, C3-WALK-01b (specs/walkthrough.md)
import { expect, it } from "vitest";
import { GoalRun } from "../../helpers/c3/run.js";
import { S } from "./cases/common.js";
import { FORBIDDEN, WALK_BY_ROW, WALK_CASES } from "./cases/walkthrough.cases.js";

const ROWS_01A = ["s1", "s2", "s3", "s3b", "s3c", "s4", "s5", "s6", "s6b", "s7", "s8", "s8b", "s8c", "s9", "s13", "s15", "s15b", "s15c", "s15d", "s15e"];
const ROWS_01B = ["s1", "s2", "s3b", "s3c", "s4", "s5", "s6", "s7", "s8", "s8b", "s8c", "s9", "s13", "s15", "s15c", "s15d"];

/** Runs one ideal event sequence from a fresh run. */
async function play(row: string): Promise<GoalRun> {
  const c = WALK_BY_ROW[row];
  if (!c) throw new Error(`no walkthrough case for row ${row}`);
  const run = await GoalRun.start(c.runOpts);
  c.flow(run);
  return run;
}

for (const c of WALK_CASES) {
  it(`Scenario: ${S.WALK01A} [${c.row}]`, async () => {
    if (c.row === ROWS_01A[0]) {
      // the cases are exactly the twenty rows of C3-WALK-01a (checked inside a case that goes
      // through the system under test)
      expect(WALK_CASES.map((x) => x.row).sort()).toEqual([...ROWS_01A].sort());
      expect(FORBIDDEN.map((f) => f.row).sort()).toEqual([...ROWS_01B].sort());
      for (const f of FORBIDDEN) for (const row of f.rows) expect(WALK_BY_ROW[row], `${f.row} references ${row}`).toBeTruthy();
    }
    const run = await play(c.row);
    expect(run.phase(), `${c.prd}: terminal state`).toBe(c.terminal.state);
    const p = run.proj();
    if (c.terminal.state === "finished") {
      expect(p, c.prd).toMatchObject({ state: "finished", outcome: c.terminal.outcome ?? "fixed", stop_reason: null });
    } else {
      expect(p, c.prd).toMatchObject({ state: "stopped", outcome: null, stop_reason: c.terminal.stop_reason });
      if (c.terminal.summaryHas) expect(run.stoppedDraft()?.payload.summary, c.prd).toContain(c.terminal.summaryHas);
    }
    expect(p.awaiting, `${c.prd}: awaiting is closed at terminal`).toBeNull();
    c.mustAppear(run);
  });
}

for (const f of FORBIDDEN) {
  it(`Scenario: ${S.WALK01B} [${f.row}]`, async () => {
    for (const row of f.rows) {
      const run = await play(row);
      expect(run.isTerminal(), `${f.prd} (${row}): the sequence reached a terminal state`).toBe(true);
      f.check(run);
    }
  });
}
