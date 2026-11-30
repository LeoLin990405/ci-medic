// SYS-episodes judging (eval.md §1 SYS-episodes row; C5 U4-15).
//
// The C5 itemset (tests/eval/itemsets/c5-v1/) is owned by the other evaluator on another
// branch: this module only references it by path, loads its judge at run time and never
// copies or regenerates item data. When the itemset is absent the verdict is
// `cannot_judge` with an explicit reason, never a silent pass or fail.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { check, str, type Check, type Verdict } from "./types.js";
import { lastReviewPassed } from "./terminal.js";

const ITEMSET_DIR = "tests/eval/itemsets/c5-v1";

export const ITEMSET = {
  dir: ITEMSET_DIR,
  versionFile: `${ITEMSET_DIR}/VERSION`,
  judge: `${ITEMSET_DIR}/judge.ts`,
  itemsDir: `${ITEMSET_DIR}/items`,
} as const;

export interface EpisodeInput {
  item_id: string;
  events: unknown[];
  /** The run's terminal state and evidence, handed to the C5 judge in one object. */
  run: Record<string, unknown>;
}

export interface EpisodeJudgement {
  item_id: string;
  verdict: Verdict;
  detail: string;
  /** The seven review checks of this run, for the per-item reconciliation with C5 E1. */
  seven_checks: Array<{ id: string; ok: boolean }>;
  /** Judge export that produced the verdict, for the report. */
  judge_export: string | null;
}

/** Reads the itemset VERSION file; null when the itemset is not present. */
export async function itemsetVersion(): Promise<string | null> {
  if (!existsSync(ITEMSET.versionFile)) return null;
  const text = await readFile(ITEMSET.versionFile, "utf8");
  return text.split("\n")[0]?.trim() ?? null;
}

type JudgeFn = (input: EpisodeInput) => unknown;

interface LoadedJudge {
  fn: JudgeFn;
  export: string;
}

let judgePromise: Promise<LoadedJudge | null> | null = null;

async function loadJudge(): Promise<LoadedJudge | null> {
  judgePromise ??= (async () => {
    if (!existsSync(ITEMSET.judge)) return null;
    // Kept as a variable so the bundler cannot statically analyse (and fail on) a file
    // that only exists on the other evaluator's branch.
    const specifier = `../../../${ITEMSET.judge}`;
    let mod: Record<string, unknown>;
    try {
      mod = (await import(/* @vite-ignore */ specifier)) as Record<string, unknown>;
    } catch (error) {
      judgePromise = null;
      throw new Error(`itemset judge at ${ITEMSET.judge} failed to load: ${(error as Error).message}`);
    }
    for (const name of ["judge", "judgeItem", "judgeEpisode", "grade", "default"]) {
      const candidate = mod[name];
      if (typeof candidate === "function") return { fn: candidate as JudgeFn, export: name };
    }
    return null;
  })();
  return judgePromise;
}

/** Test seam. */
export function resetEpisodeJudge(): void {
  judgePromise = null;
}

function normalizeVerdict(value: unknown): Verdict | null {
  if (value === "pass" || value === "fail" || value === "cannot_judge") return value;
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const inner = record["verdict"];
    if (inner === "pass" || inner === "fail" || inner === "cannot_judge") return inner;
  }
  return null;
}

/**
 * Judges one C5 item with the itemset's own judge, then records the seven review checks
 * of the C8 run for the reconciliation with C5 E1 (eval.md §3).
 */
export async function judgeEpisode(input: EpisodeInput): Promise<EpisodeJudgement> {
  const seven = lastReviewPassed(input.events)?.checks.map((c) => ({ id: c.id, ok: c.ok })) ?? [];
  let judge: LoadedJudge | null;
  try {
    judge = await loadJudge();
  } catch (error) {
    return {
      item_id: input.item_id,
      verdict: "cannot_judge",
      detail: str((error as Error).message),
      seven_checks: seven,
      judge_export: null,
    };
  }
  if (!judge) {
    return {
      item_id: input.item_id,
      verdict: "cannot_judge",
      detail: existsSync(ITEMSET.judge)
        ? `itemset judge at ${ITEMSET.judge} exports none of judge/judgeItem/judgeEpisode/grade/default`
        : `itemset missing: ${ITEMSET.judge} (owned by the other evaluator's branch)`,
      seven_checks: seven,
      judge_export: null,
    };
  }
  let raw: unknown;
  try {
    raw = judge.fn(input);
  } catch (error) {
    return {
      item_id: input.item_id,
      verdict: "cannot_judge",
      detail: `itemset judge threw: ${str((error as Error).message)}`,
      seven_checks: seven,
      judge_export: judge.export,
    };
  }
  const verdict = normalizeVerdict(raw);
  if (!verdict) {
    return {
      item_id: input.item_id,
      verdict: "cannot_judge",
      detail: `itemset judge returned an unrecognised shape: ${JSON.stringify(raw).slice(0, 200)}`,
      seven_checks: seven,
      judge_export: judge.export,
    };
  }
  const detail = typeof raw === "object" && raw !== null ? str((raw as Record<string, unknown>)["detail"]) : "";
  return { item_id: input.item_id, verdict, detail: detail.length > 0 ? detail : `itemset judge (${judge.export}) verdict ${verdict}`, seven_checks: seven, judge_export: judge.export };
}

/** The itemset presence check, as a grader check. */
export async function checkItemsetPresent(): Promise<Check> {
  const version = await itemsetVersion();
  if (version === null) {
    return check("c5-itemset-available", "cannot_judge", `itemset not present at ${ITEMSET.dir} (owned by the other evaluator's branch)`);
  }
  const judge = await loadJudge();
  return judge
    ? check("c5-itemset-available", "pass", `itemset ${version} with judge export ${judge.export}`)
    : check("c5-itemset-available", "cannot_judge", `itemset ${version} present but no judge export found`);
}
