// C3-SM-03a (specs/state-machine.md): every row of the Examples table, driven by cases/transitions.cases.ts
import { expect, it } from "vitest";
import { GoalRun, deepEvents } from "../../helpers/c3/run.js";
import { expectEffects, S, stoppedDraft } from "./cases/common.js";
import { TRANSITION_CASES } from "./cases/transitions.cases.js";

const ROWS = [
  "r01", "r01-container", "r02", "r03", "r04", "r04-takeover", "r05", "r06", "r06-exhaust", "r07", "r08", "r09", "r10", "r11", "r12", "r13", "r14",
  "r15", "r16", "r17-tokens", "r17-runs", "r18", "r19", "r20", "r21", "r22", "r23", "r24-step", "r24-invalid", "r24-timeout", "r25", "r26",
  "r27", "r28", "r29", "r30", "r31", "r32-timeout", "r32-crash", "r32-runaway", "r32-runaway-l0", "r33-timeout", "r33-crashed", "r33-killed",
  "r33-cancelled", "r34", "r35-sandbox", "r35-unconfirmed", "r35-claims", "r35-claims-started", "r35-executor", "r36", "r37", "r38", "r39",
  "r40", "r41-rejected", "r41-timeout", "r41-dead", "r41-sandbox", "r42", "r43-replan", "r43-exhausted", "r44", "r45", "r46", "r47", "r48-l2",
  "r48-l0", "r48-l3", "r49", "r50", "r51", "r52", "r53", "r54", "r55",
];

for (const c of TRANSITION_CASES) {
  it(`Scenario: ${S.SM03A} [${c.row}]`, async () => {
    const run = c.empty ? await GoalRun.empty(c.runOpts) : await GoalRun.start(c.runOpts);
    if (c.row === ROWS[0]) {
      // the cases are exactly the 77 rows of the Examples table, once each (checked inside a case so
      // that every test of this file goes through the system under test)
      const rows = TRANSITION_CASES.map((x) => x.row);
      expect([...rows].sort()).toEqual([...ROWS].sort());
      expect(new Set(rows).size).toBe(rows.length);
    }
    await c.given?.(run);
    const rec = c.when(run);
    expect(run.records[rec.event.goal_seq - 1], "the stepped event is in the log at its seq").toBe(rec);
    expect(run.phase(), `${c.row}: new phase (transition row ${c.tableRow})`).toBe(typeof c.phase === "function" ? c.phase(run) : c.phase);
    expectEffects(rec, c.effects(run, rec), `${c.row}: effects (row ${c.tableRow})`);
    if (c.stop) {
      expect(run.proj(), `${c.row}: projection`).toMatchObject({ state: "stopped", outcome: null, stop_reason: c.stop.reason, awaiting: null });
      if (!c.stop.external) {
        const d = stoppedDraft(rec);
        expect(d.payload.reason, `${c.row}: stop reason`).toBe(c.stop.reason);
        if (c.stop.summaryHas) expect(d.payload.summary, `${c.row}: summary`).toContain(c.stop.summaryHas);
        // the stop hangs off the event that caused it, or off the cascade event the table names
        const causes = deepEvents(rec).map((e) => e.id);
        expect(causes, `${c.row}: causation`).toContain(d.causation_id);
        expect(d).toMatchObject({ type: "goal.stopped", v: 1, actor: "host" });
        expect(Array.isArray(d.payload.side_effects), "side_effects is a list").toBe(true);
      }
    }
    await c.then?.(run, rec);
  });
}
