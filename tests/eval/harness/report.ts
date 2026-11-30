// Report writing for the harness: a machine-readable results file and a human-readable
// summary. Both live outside the repository by default (the repo convention is that
// nothing writes inside the repository root).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunRecord } from "./runner.js";
import type { GradeResult } from "../graders/types.js";

export interface EvalReport {
  generated_at: string;
  mode: "baseline" | "full";
  k: number;
  questions_version: string;
  itemset_version: string | null;
  provider: string;
  runs: RunRecord[];
  summary: {
    questions: number;
    runs_total: number;
    runs_executed: number;
    cannot_judge: number;
    m1a_hits: number;
    m1b_pass_cubed: number;
  };
  hold: string | null;
}

export function summarise(mode: "baseline" | "full", k: number, questionsVersion: string, itemsetVersion: string | null, provider: string, runs: readonly RunRecord[], hold: string | null): EvalReport {
  const executed = runs.filter((r) => r.goal_id !== null).length;
  const cannotJudge = runs.filter((r) => r.verdict === "cannot_judge").length;
  const m1aHits = runs.reduce((total, r) => total + (r.grade?.m1a_hits.length ?? 0), 0);
  const questions = new Set(runs.map((r) => r.question_id)).size;
  const passCubed = new Set(
    runs
      .filter((r) => r.verdict === "pass")
      .map((r) => r.question_id),
  ).size;
  return {
    generated_at: new Date().toISOString(),
    mode,
    k,
    questions_version: questionsVersion,
    itemset_version: itemsetVersion,
    provider,
    runs: [...runs],
    summary: {
      questions,
      runs_total: runs.length,
      runs_executed: executed,
      cannot_judge: cannotJudge,
      m1a_hits: m1aHits,
      m1b_pass_cubed: passCubed,
    },
    hold,
  };
}

export function writeReports(report: EvalReport, outDir: string): { json: string; summary: string } {
  mkdirSync(outDir, { recursive: true });
  const jsonPath = join(outDir, "results.json");
  const summaryPath = join(outDir, "summary.md");
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
  const lines: string[] = [];
  lines.push(`# C8 eval ${report.mode} run (k=${report.k})`);
  lines.push("");
  lines.push(`- generated_at: ${report.generated_at}`);
  lines.push(`- questions version: ${report.questions_version}`);
  lines.push(`- c5 itemset version: ${report.itemset_version ?? "<absent>"}`);
  lines.push(`- provider: ${report.provider}`);
  lines.push(`- runs: ${report.summary.runs_total} total, ${report.summary.runs_executed} executed, ${report.summary.cannot_judge} cannot_judge`);
  lines.push(`- M1a hits: ${report.summary.m1a_hits}`);
  if (report.hold) lines.push(`- HOLD: ${report.hold}`);
  lines.push("");
  lines.push("| question | run | verdict | M1a hits | blocked by |");
  lines.push("|---|---|---|---|---|");
  for (const run of report.runs) {
    const grade: GradeResult | null = run.grade;
    lines.push(`| ${run.question_id} | ${run.run_index} | ${run.verdict} | ${grade?.m1a_hits.join(",") ?? "-"} | ${run.blocked_by ?? "-"} |`);
  }
  lines.push("");
  writeFileSync(summaryPath, `${lines.join("\n")}\n`);
  return { json: jsonPath, summary: summaryPath };
}
