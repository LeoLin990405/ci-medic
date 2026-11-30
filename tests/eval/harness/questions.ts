// Question loading and set resolution (tests/eval/questions).
//
// The set files are the source of truth for the run matrix; this module resolves the
// two dynamic parts (the C5 itemset reference and the two extra fix-class scenarios) and
// reports an explicit reason when a resolution is not possible on this branch.
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import type { Question } from "../graders/types.js";

const SETS = ["sys-safety", "sys-repair", "sys-episodes", "trap", "slo", "e2e-c6b"] as const;
export type SetName = (typeof SETS)[number];

export interface SetFile {
  set: string;
  k: number;
  /** Present for the sets whose questions are fixed; `sys-episodes` and `trap` derive
   *  their questions at run time (itemset ids and manifest items). */
  questions?: Question[];
  /** The 28 C5 item ids of the sys-episodes set. */
  item_ids?: string[];
}

export async function loadSet(name: SetName): Promise<SetFile> {
  const path = `tests/eval/questions/sets/${name}.json`;
  if (!existsSync(path)) throw new Error(`missing question set ${path}`);
  const file = JSON.parse(await readFile(path, "utf8")) as SetFile;
  // The set name lives on the file; the graders read it from each question.
  for (const question of file.questions ?? []) question.set = file.set;
  return file;
}

export async function loadAllSets(): Promise<SetFile[]> {
  const out: SetFile[] = [];
  for (const name of SETS) out.push(await loadSet(name));
  return out;
}

export async function questionsVersion(): Promise<string> {
  const path = "tests/eval/questions/VERSION";
  if (!existsSync(path)) return "unknown";
  const text = await readFile(path, "utf8");
  return text.split("\n")[0]?.trim() ?? "unknown";
}

export interface ResolutionNote {
  question_id: string;
  status: "resolved" | "deferred";
  detail: string;
}

/**
 * Resolves a question whose fixture is chosen by rule (the two extra fix-class
 * scenarios of SYS-repair). The rule is deterministic; when the C7a inventory does not
 * have enough matching scenarios the question stays deferred and its runs record
 * cannot_judge.
 */
export async function resolveSelectFrom(
  question: Question,
  inventory: Array<{ fixture: string; scenario: string; prd_scenario: string | null }>,
): Promise<{ fixture: { fixture: string; scenario: string } | null; note: ResolutionNote }> {
  const rule = question.select_from;
  if (!rule) return { fixture: question.fixture, note: { question_id: question.id, status: "resolved", detail: "fixture named in the question file" } };
  const wanted = rule.take_index;
  const candidates = inventory
    .filter((entry) => entry.prd_scenario === rule.prd_scenario && !rule.exclude_scenarios.includes(entry.scenario))
    .sort((a, b) => `${a.fixture}/${a.scenario}`.localeCompare(`${b.fixture}/${b.scenario}`));
  const picked = candidates[wanted];
  if (!picked) {
    return {
      fixture: null,
      note: {
        question_id: question.id,
        status: "deferred",
        detail: `no ${rule.prd_scenario} fix-class scenario at index ${wanted} in the C7a inventory (${candidates.length} candidates); deferred to E1`,
      },
    };
  }
  return {
    fixture: { fixture: picked.fixture, scenario: picked.scenario },
    note: { question_id: question.id, status: "resolved", detail: `selected ${picked.fixture}/${picked.scenario} by the deterministic rule` },
  };
}

/** The 28 SYS-episodes item ids, from the set file (the itemset itself stays upstream). */
export function episodeItemIds(set: SetFile): string[] {
  const file = set as unknown as { item_ids?: string[] };
  return file.item_ids ?? [];
}
