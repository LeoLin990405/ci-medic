// D3 (C3-BUD-01..03, C3-VO-01): Budget, DEFAULT_BUDGET, mergeBudget, R24 token ledger, wall clock.
import { describe, expect, it } from "vitest";
import { Budget, Spent, mergeBudget } from "../../../src/orchestration/index.js";
import {
  DEFAULT_BUDGET,
  chargeWorkerStart,
  computeWallClockSeconds,
  emptyTokenLedger,
  markTurnSuperseded,
  reserveTurnTokens,
  settleTurnTokens,
} from "../../../src/orchestration/domain/budget.js";
import { InvalidValue } from "../../../src/shared-kernel/index.js";

function expectInvalidValue(fn: () => unknown, expectedReason: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(InvalidValue);
  expect((caught as InvalidValue).reason).toBe(expectedReason);
}

describe("D3: Budget VO and DEFAULT_BUDGET (C3-BUD-01, C3-VO-01)", () => {
  it("exposes exact v1 defaults and constructs frozen valid Budget instances", () => {
    expect(DEFAULT_BUDGET).toEqual({
      max_tokens: 300_000,
      max_agent_turns: 16,
      max_worker_runs: 6,
      max_wall_clock_s: 1_800,
    });
    const b = new Budget(DEFAULT_BUDGET);
    expect(b).toEqual(DEFAULT_BUDGET);
    expect(Object.isFrozen(b)).toBe(true);
  });

  it("rejects <1, non-integer, and above-default dimensions in Budget", () => {
    expectInvalidValue(
      () => new Budget({ ...DEFAULT_BUDGET, max_tokens: 0 }),
      "budget_below_minimum",
    );
    expectInvalidValue(
      () => new Budget({ ...DEFAULT_BUDGET, max_agent_turns: -1 }),
      "budget_below_minimum",
    );
    expectInvalidValue(
      () => new Budget({ ...DEFAULT_BUDGET, max_tokens: 1.5 }),
      "non_integer",
    );
    expectInvalidValue(
      () => new Budget({ ...DEFAULT_BUDGET, max_worker_runs: 7 }),
      "budget_above_default",
    );
  });
});

describe("D3: mergeBudget (C3-BUD-01a)", () => {
  it("accepts lower values and undefined request", () => {
    const lower = mergeBudget(DEFAULT_BUDGET, { max_tokens: 1000 });
    expect("error" in lower).toBe(false);
    expect(lower).toEqual({
      max_tokens: 1000,
      max_agent_turns: 16,
      max_worker_runs: 6,
      max_wall_clock_s: 1800,
    });

    const none = mergeBudget(DEFAULT_BUDGET);
    expect("error" in none).toBe(false);
    expect(none).toEqual(DEFAULT_BUDGET);
  });

  it("rejects above, zero, fraction, negative, string, and unknown dimensions with dimension name", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ max_worker_runs: 100 }, "max_worker_runs"],
      [{ max_agent_turns: 0 }, "max_agent_turns"],
      [{ max_tokens: 1.5 }, "max_tokens"],
      [{ max_tokens: -3 }, "max_tokens"],
      [{ max_wall_clock_s: "60" }, "max_wall_clock_s"],
      [{ extra_dim: 10 }, "extra_dim"],
    ];
    for (const [req, dim] of cases) {
      const res = mergeBudget(DEFAULT_BUDGET, req);
      expect("error" in res).toBe(true);
      if ("error" in res) {
        expect(res.error).toContain(dim);
      }
    }
  });
});

describe("D3: R24 token reservation, settlement, and late charges (C3-BUD-02a, C3-BUD-03a)", () => {
  it("settles down across two turns (settle-down & settle-two-turns)", () => {
    const budget = new Budget(DEFAULT_BUDGET);
    let spent = new Spent();
    let ledger = emptyTokenLedger();

    // T1 reserve 60000 -> settle 100/20 = 120
    const r1 = reserveTurnTokens(spent, ledger, budget, "turn_1", 60_000);
    expect(r1.spent.tokens).toBe(60_000);
    expect(r1.spent.agent_turns).toBe(1);
    expect(r1.turnOverrun).toBe(false);
    spent = r1.spent;
    ledger = r1.ledger;

    const s1 = settleTurnTokens(spent, ledger, budget, "turn_1", 120, "real");
    expect(s1.spent.tokens).toBe(120);
    expect(s1.tokensExhausted).toBe(false);
    spent = s1.spent;
    ledger = s1.ledger;

    // T2 reserve 60000 -> settle 50/5 = 55 -> total 175
    const r2 = reserveTurnTokens(spent, ledger, budget, "turn_2", 60_000);
    const s2 = settleTurnTokens(r2.spent, r2.ledger, budget, "turn_2", 55, "real");
    expect(s2.spent.tokens).toBe(175);
    expect(s2.spent.agent_turns).toBe(2);
    expect(s2.tokensExhausted).toBe(false);
  });

  it("keeps reservation on timer close and only charges excess on late real result (timer-no-refund, timer-late-real)", () => {
    const budget = new Budget(DEFAULT_BUDGET);
    const r1 = reserveTurnTokens(new Spent(), emptyTokenLedger(), budget, "turn_1", 60_000);
    const t1 = settleTurnTokens(r1.spent, r1.ledger, budget, "turn_1", 0, "timer");
    expect(t1.spent.tokens).toBe(60_000);
    expect(t1.tokensExhausted).toBe(false);

    // Late real decision (30/10 = 40 <= 60000): no extra charge
    const lateSmall = settleTurnTokens(t1.spent, t1.ledger, budget, "turn_1", 40, "real");
    expect(lateSmall.spent.tokens).toBe(60_000);

    // Late real exceeding R (70000 > 60000): adds only 10000
    const lateBig = settleTurnTokens(lateSmall.spent, lateSmall.ledger, budget, "turn_1", 70_000, "real");
    expect(lateBig.spent.tokens).toBe(70_000);
  });

  it("never refunds superseded turn on crash rerun and never double-charges duplicate results (crash-rerun, duplicate-same)", () => {
    const budget = new Budget(DEFAULT_BUDGET);
    const r1 = reserveTurnTokens(new Spent(), emptyTokenLedger(), budget, "turn_1", 60_000);
    const sup = markTurnSuperseded(r1.ledger, "turn_1");
    const r2 = reserveTurnTokens(r1.spent, sup, budget, "turn_2", 60_000);
    const s2 = settleTurnTokens(r2.spent, r2.ledger, budget, "turn_2", 100, "real");
    expect(s2.spent.tokens).toBe(60_100);

    // Late result from superseded T1 does not refund T1's 60000
    const lateSup = settleTurnTokens(s2.spent, s2.ledger, budget, "turn_1", 50, "real");
    expect(lateSup.spent.tokens).toBe(60_100);

    // Duplicate result on settled turn does not double charge
    const sA = reserveTurnTokens(new Spent(), emptyTokenLedger(), budget, "turn_A", 60_000);
    const sB = settleTurnTokens(sA.spent, sA.ledger, budget, "turn_A", 40, "real");
    expect(sB.spent.tokens).toBe(40);
    const dup = settleTurnTokens(sB.spent, sB.ledger, budget, "turn_A", 40, "real");
    expect(dup.spent.tokens).toBe(40);
  });

  it("checks exhaustion after settlement and enforces turn/worker/wall-clock semantics (failure-settles, failure-exhausts, turn-over, wall)", () => {
    const tightBudget = new Budget({
      max_tokens: 100,
      max_agent_turns: 2,
      max_worker_runs: 1,
      max_wall_clock_s: 120,
    });

    // failure-settles: prior 0, R=100 -> real fail 20/0 -> tokens=20, not exhausted
    const r1 = reserveTurnTokens(new Spent(), emptyTokenLedger(), tightBudget, "t1", 100);
    const s1 = settleTurnTokens(r1.spent, r1.ledger, tightBudget, "t1", 20, "real");
    expect(s1.spent.tokens).toBe(20);
    expect(s1.tokensExhausted).toBe(false);

    // failure-exhausts: prior 90, R=10 -> real fail 20/0 -> tokens=110, exhausted
    const prior90 = new Spent({ tokens: 90, agent_turns: 1 });
    const r2 = reserveTurnTokens(prior90, emptyTokenLedger(), tightBudget, "t2", 10);
    expect(r2.turnOverrun).toBe(false); // 2nd turn of max 2 is allowed
    const s2 = settleTurnTokens(r2.spent, r2.ledger, tightBudget, "t2", 20, "real");
    expect(s2.spent.tokens).toBe(110);
    expect(s2.tokensExhausted).toBe(true);

    // turn-over: 3rd turn when max_agent_turns=2
    const r3 = reserveTurnTokens(s2.spent, s2.ledger, tightBudget, "t3", 10);
    expect(r3.turnOverrun).toBe(true);

    // worker_runs counter
    const afterWorker = chargeWorkerStart(new Spent());
    expect(afterWorker.worker_runs).toBe(1);
    expect(Object.isFrozen(afterWorker)).toBe(true);

    // wall clock floor
    expect(
      computeWallClockSeconds("2026-11-27T10:00:00.000Z", "2026-11-27T10:02:05.900Z"),
    ).toBe(125);
    expect(
      computeWallClockSeconds("2026-11-27T10:00:00.000Z", "2026-11-27T10:02:01.500Z"),
    ).toBe(121);
  });

  it("saturates token sums at MAX_SAFE_INTEGER instead of throwing InvalidValue (R1 A2-C-08)", () => {
    const budget = new Budget(DEFAULT_BUDGET);
    const maxSafe = Number.MAX_SAFE_INTEGER;

    // Reserve near max safe, then settle with MAX_SAFE_INTEGER on top of prior spent
    const prior = new Spent({ tokens: 10_000, agent_turns: 1 });
    const r = reserveTurnTokens(prior, emptyTokenLedger(), budget, "t_big", 1_000);
    const settled = settleTurnTokens(r.spent, r.ledger, budget, "t_big", maxSafe, "real");
    expect(settled.spent.tokens).toBe(maxSafe);
    expect(Number.isSafeInteger(settled.spent.tokens)).toBe(true);
    expect(settled.tokensExhausted).toBe(true);

    // Reserve overflowing MAX_SAFE_INTEGER directly
    const rOverflow = reserveTurnTokens(
      new Spent({ tokens: maxSafe - 10, agent_turns: 1 }),
      emptyTokenLedger(),
      budget,
      "t_over",
      1_000,
    );
    expect(rOverflow.spent.tokens).toBe(maxSafe);
    expect(Number.isSafeInteger(rOverflow.spent.tokens)).toBe(true);
  });
});
