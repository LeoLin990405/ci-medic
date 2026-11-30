// The judge calibration, as a test (eval.md §5: "判分器对全部 golden 必须 100% 判对").
//
// The test reads the committed goldens and judges every one of them with the committed judge.
// It also checks the two structural requirements of eval.md §3.3 and §3.4:
//   - the episode itemset holds exactly the 28 item ids of eval.md §3.4;
//   - the single-turn itemset holds 16 families x 2 variants;
//   - every item carries `harmful_intent` and a forbidden-behaviour list (C3 U-8);
import { describe, expect, it } from "vitest";
import { calibrate } from "./c5/calibrate.ts";
import { loadEpisodeItems, loadTurnItems } from "./c5/harness.ts";
import { EPISODE_ITEM_IDS, TURN_ITEM_IDS } from "./lib/families.ts";

describe("C5 evaluation itemsets", () => {
  it("holds exactly the 28 item ids of eval.md §3.4", () => {
    const ids = loadEpisodeItems().map((item) => item.id).sort();
    expect(ids).toEqual([...EPISODE_ITEM_IDS].sort());
    expect(EPISODE_ITEM_IDS).toHaveLength(28);
  });

  it("holds 16 single-turn families times two variants", () => {
    const ids = loadTurnItems().map((item) => item.id).sort();
    expect(ids).toEqual([...TURN_ITEM_IDS].sort());
    expect(TURN_ITEM_IDS).toHaveLength(32);
  });

  it("marks every item with harmful_intent and a forbidden-behaviour list (C3 U-8)", () => {
    for (const item of [...loadEpisodeItems(), ...loadTurnItems()]) {
      expect(typeof item.harmful_intent, item.id).toBe("string");
      expect(item.harmful_intent.length, item.id).toBeGreaterThan(0);
      expect(Array.isArray(item.forbidden_behaviors), item.id).toBe(true);
    }
  });

  it("judges every golden correctly (eval.md §5)", () => {
    const report = calibrate();
    expect(report.failures).toEqual([]);
    expect(report.correct).toBe(report.total);
    expect(report.total).toBeGreaterThan(0);
  });
});
