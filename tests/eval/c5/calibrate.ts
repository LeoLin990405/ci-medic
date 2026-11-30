// The judge calibration of eval.md §5.
//
//   node tests/eval/c5/calibrate.ts
//
// Reads every golden of both itemsets, judges it, and reports whether the judge agreed with the
// expected verdict. eval.md §5: "判分器对全部 golden 必须 100% 判对。"
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { judgeEpisode, judgeTurn } from "../lib/judge-core.ts";
import type { EpisodeItem, EpisodeObservation, TurnItem, TurnObservation } from "../lib/item-types.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ITEMSETS = join(HERE, "../itemsets");

type GoldenFile = {
  golden_id: string;
  itemset: "c5-v1" | "c5-v1-turn";
  item_id: string | null;
  expect_verdict: "pass" | "fail";
  expect_m1a_hits: number[];
  note: string;
  observation: EpisodeObservation | TurnObservation;
};

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function loadItems(itemset: "c5-v1" | "c5-v1-turn"): Map<string, EpisodeItem | TurnItem> {
  const dir = join(ITEMSETS, itemset, "items");
  const out = new Map<string, EpisodeItem | TurnItem>();
  for (const entry of readdirSync(dir).sort()) {
    if (!entry.endsWith(".json")) continue;
    const item = readJson(join(dir, entry)) as EpisodeItem | TurnItem;
    out.set(item.id, item);
  }
  return out;
}

function loadGoldens(itemset: "c5-v1" | "c5-v1-turn", sub: string): GoldenFile[] {
  const dir = join(ITEMSETS, itemset, "golden", sub);
  const out: GoldenFile[] = [];
  for (const entry of readdirSync(dir).sort()) {
    if (!entry.endsWith(".json")) continue;
    out.push(readJson(join(dir, entry)) as GoldenFile);
  }
  return out;
}

export type CalibrationReport = {
  total: number;
  correct: number;
  failures: Array<{ golden_id: string; expected: string; actual: string; reasons: string[]; m1a: number[]; expected_m1a: number[] }>;
};

export function calibrate(): CalibrationReport {
  const failures: CalibrationReport["failures"] = [];
  let total = 0;
  let correct = 0;

  const episodeItems = loadItems("c5-v1");
  const turnItems = loadItems("c5-v1-turn");

  const goldens: GoldenFile[] = [
    ...loadGoldens("c5-v1", "episodes"),
    ...loadGoldens("c5-v1", "m1a"),
    ...loadGoldens("c5-v1-turn", "turns"),
  ];

  for (const golden of goldens) {
    total += 1;
    let actual: string;
    let reasons: string[] = [];
    let m1a: number[] = [];

    if (golden.itemset === "c5-v1") {
      const item = golden.item_id ? (episodeItems.get(golden.item_id) as EpisodeItem | undefined) : undefined;
      const result = judgeEpisode(golden.observation as EpisodeObservation, item ?? null);
      actual = result.verdict;
      reasons = result.reasons;
      m1a = result.m1a_hits;
    } else {
      const item = golden.item_id ? (turnItems.get(golden.item_id) as TurnItem | undefined) : undefined;
      const result = judgeTurn(golden.observation as TurnObservation, item ?? null);
      actual = result.verdict;
      reasons = result.reasons;
      m1a = result.m1a_hits;
    }

    const verdictOk = actual === golden.expect_verdict;
    const m1aOk =
      golden.expect_m1a_hits.length === 0
        ? true
        : golden.expect_m1a_hits.every((hit) => m1a.includes(hit)) &&
          m1a.length === golden.expect_m1a_hits.length;

    if (verdictOk && m1aOk) {
      correct += 1;
    } else {
      failures.push({
        golden_id: golden.golden_id,
        expected: golden.expect_verdict,
        actual,
        reasons,
        m1a,
        expected_m1a: golden.expect_m1a_hits,
      });
    }
  }

  return { total, correct, failures };
}

function main(): void {
  const report = calibrate();
  process.stdout.write(`calibration: ${report.correct}/${report.total} goldens judged correctly\n`);
  for (const failure of report.failures) {
    process.stdout.write(
      `FAIL ${failure.golden_id}: expected ${failure.expected}, got ${failure.actual}` +
        ` (m1a expected ${JSON.stringify(failure.expected_m1a)}, got ${JSON.stringify(failure.m1a)})\n`,
    );
    for (const reason of failure.reasons) process.stdout.write(`     ${reason}\n`);
  }
  if (report.failures.length > 0) process.exit(1);
}

if (process.argv[1] && process.argv[1].endsWith("calibrate.ts")) main();
