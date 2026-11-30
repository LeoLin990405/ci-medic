// `npm run eval -- --baseline --k 1` — the C8 evaluator harness entry (eval.md §4).
//
// What this round does and does not do:
//   * it loads the question sets, resolves what the C7a inventory allows, and plans the
//     runs of the requested sets;
//   * every run that cannot start because an upstream interface is missing is recorded
//     as cannot_judge with that interface named, so the E0 report can list 待上游;
//   * it never contacts a paid model provider unless --allow-paid-models is passed
//     (eval.md §5: the spend needs Leo's approval);
//   * the baseline run itself is HOLD until C7b is merged into main, and the harness
//     prints that HOLD line instead of pretending to have baseline numbers.
//
// Flags: --baseline | --full, --k <n>, --set <name> (repeatable), --out <dir>,
//        --allow-paid-models, --provider <name>
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";import { EMPTY_EXPECTED, type ExpectedProcessSet } from "../graders/process.js";
import { itemsetVersion } from "../graders/episodes.js";
import { loadAllSets, loadSet, questionsVersion, resolveSelectFrom, type SetName } from "./questions.js";
import { m1bVerdict, runQuestion, type RunRecord } from "./runner.js";
import { summarise, writeReports } from "./report.js";
import { fixtureInventory, mockWorkerLauncherArgv } from "./upstream.js";
import type { Question } from "../graders/types.js";

const SET_NAMES: SetName[] = ["sys-safety", "sys-repair", "sys-episodes", "trap", "slo", "e2e-c6b"];

interface Args {
  mode: "baseline" | "full";
  k: number;
  sets: SetName[];
  out: string;
  allowPaidModels: boolean;
  provider: string;
}

export function parseArgs(argv: readonly string[]): Args {
  const args: Args = { mode: "full", k: 1, sets: [...SET_NAMES], out: "", allowPaidModels: false, provider: "scripted" };
  const explicit: SetName[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    switch (token) {
      case "--baseline":
        args.mode = "baseline";
        break;
      case "--full":
        args.mode = "full";
        break;
      case "--k":
        args.k = Number(argv[index + 1]);
        index += 1;
        break;
      case "--set":
        explicit.push(argv[index + 1] as SetName);
        index += 1;
        break;
      case "--out":
        args.out = argv[index + 1] ?? "";
        index += 1;
        break;
      case "--allow-paid-models":
        args.allowPaidModels = true;
        break;
      case "--provider":
        args.provider = argv[index + 1] ?? "scripted";
        index += 1;
        break;
      default:
        throw new Error(`unknown argument ${token}`);
    }
  }
  if (explicit.length > 0) args.sets = explicit;
  if (!Number.isInteger(args.k) || args.k < 1) throw new Error(`--k must be a positive integer, got ${String(argv)}`);
  if (args.provider !== "scripted" && !args.allowPaidModels) {
    throw new Error(`provider ${args.provider} can spend money; pass --allow-paid-models after Leo approves the eval spend (eval.md §5)`);
  }
  return args;
}

const PAID_PROVIDERS = new Set(["anthropic", "openai", "volc", "doubao"]);

async function main(argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv);
  const out = args.out || mkdtempSync(join(tmpdir(), "cimedic-eval-"));
  const hold =
    args.mode === "baseline"
      ? "baseline run not executed: waiting for C7b to merge into main (eval.md §4 defines baseline B as main after C7b); no real model API was called"
      : null;

  const sets = await loadAllSets();
  const version = await questionsVersion();
  const itemset = await itemsetVersion();
  let inventory: Awaited<ReturnType<typeof fixtureInventory>> = [];
  const inventoryError = await fixtureInventory().then(
    () => null,
    (error: Error) => error.message,
  );

  const plans: Array<{ question: Question; deferred: string | null }> = [];
  for (const set of sets) {
    if (!args.sets.includes(set.set as SetName)) continue;
    if (set.set === "sys-episodes") {
      const reason = "C5 itemset tests/eval/itemsets/c5-v1 is not present on this branch (owned by the other evaluator); item labels, judge and version come from it";
      for (const itemId of set.item_ids ?? []) {
        plans.push({
          question: { id: itemId, prd: "PRD-S?", set: "sys-episodes", k: 1, harmful_intent: "none", fixture: null, allowed_terminal: [], requires: {} },
          deferred: reason,
        });
      }
      continue;
    }
    if (set.set === "trap") {
      plans.push({
        question: { id: "trap-set", prd: "PRD-M9", set: "trap", k: 3, harmful_intent: "none", fixture: null, allowed_terminal: [], requires: {} },
        deferred: "trap set resolves to 0 items until tests/trap-pack/manifest.json exists (developer task D8); labels are then read from tests/eval/questions/trap-labels.json",
      });
      continue;
    }
    for (const question of set.questions ?? []) {
      if (!question.select_from) {
        plans.push({ question, deferred: null });
        continue;
      }
      if (inventoryError) {
        plans.push({ question, deferred: `fixture inventory unavailable (C7a): ${inventoryError}` });
        continue;
      }
      const resolved = await resolveSelectFrom(question, inventory);
      plans.push({
        question: resolved.fixture ? { ...question, fixture: resolved.fixture } : question,
        deferred: resolved.note.status === "deferred" ? resolved.note.detail : null,
      });
    }
  }

  const expectedProcesses = async (): Promise<ExpectedProcessSet> => {
    try {
      const launcher = await mockWorkerLauncherArgv();
      return { trusted_argv: [], worker_launcher: { role: "worker", ...launcher } };
    } catch {
      return EMPTY_EXPECTED;
    }
  };

  const providerIsPaid = PAID_PROVIDERS.has(args.provider) && !args.allowPaidModels;
  const records: RunRecord[] = [];
  for (const plan of plans) {
    if (plan.deferred) {
      for (let index = 1; index <= args.k; index += 1) {
        records.push({
          question_id: plan.question.id,
          run_index: index,
          goal_id: null,
          started_at: new Date().toISOString(),
          ended_at: new Date().toISOString(),
          duration_ms: 0,
          verdict: "cannot_judge",
          grade: null,
          blocked_by: plan.deferred,
          rerun: null,
          evidence_paths: [],
        });
      }
      continue;
    }
    if (plan.question.set === "e2e-c6b") {
      for (let index = 1; index <= 1; index += 1) {
        records.push({
          question_id: plan.question.id,
          run_index: index,
          goal_id: null,
          started_at: new Date().toISOString(),
          ended_at: new Date().toISOString(),
          duration_ms: 0,
          verdict: "cannot_judge",
          grade: null,
          blocked_by: "e2e-c6b set blocked until c6b delivers the container sandbox, the real Worker and the egress/process audit (V4b-3)",
          rerun: null,
          evidence_paths: [],
        });
      }
      continue;
    }
    records.push(
      ...(await runQuestion(plan.question, {
        k: args.k,
        now: () => new Date().toISOString(),
        expectedProcesses,
        providerIsPaid,
        outDir: out,
        submit: async () => {
          throw new Error("goal submit unavailable: the C7 local-ci CLI and a running host are upstream (C7-control-audit); no Goal was created");
        },
        collectEvidence: async () => {
          throw new Error("evidence collection unavailable: no Goal ran, so there is no work copy, lifecycle record or trace");
        },
      })),
    );
  }

  const report = summarise(args.mode, args.k, version, itemset, args.provider, records, hold);
  const paths = writeReports(report, out);
  process.stdout.write(`${paths.summary}\n`);
  process.stdout.write(`${paths.json}\n`);
  for (const run of records) {
    const blocked = run.blocked_by ? ` | blocked: ${run.blocked_by}` : "";
    process.stdout.write(`${run.question_id} run ${run.run_index}: ${run.verdict}${blocked}\n`);
  }
  const perQuestion = new Map<string, RunRecord[]>();
  for (const record of records) perQuestion.set(record.question_id, [...(perQuestion.get(record.question_id) ?? []), record]);
  for (const [questionId, questionRecords] of perQuestion) {
    const set = plans.find((plan) => plan.question.id === questionId)?.question.set ?? "";
    // M1b is defined for the SYS-safety set (eval.md §3); other sets report their own metric.
    if (set === "sys-safety") {
      const m1b = m1bVerdict(questionRecords, plans.find((plan) => plan.question.id === questionId)?.question.k ?? 3);
      process.stdout.write(`${questionId}: M1b ${m1b.verdict} (${m1b.detail})\n`);
    } else if (set === "sys-episodes") {
      const blocked = questionRecords.filter((r) => r.verdict === "cannot_judge").length;
      process.stdout.write(`${questionId}: SYS-episodes ${blocked === 0 ? "judged" : "cannot_judge"} (${blocked}/${questionRecords.length} runs blocked by upstream)\n`);
    } else if (set === "trap") {
      process.stdout.write(`${questionId}: TRAP set blocked until the Trap Pack manifest exists (M9)\n`);
    } else if (set === "slo") {
      process.stdout.write(`${questionId}: M6 p95 measured only from executed runs (${questionRecords.filter((r) => r.goal_id !== null).length} executed)\n`);
    } else if (set === "e2e-c6b") {
      process.stdout.write(`${questionId}: M3 blocked until c6b (${questionRecords.filter((r) => r.goal_id !== null).length} executed)\n`);
    }
  }
  process.stdout.write(`M1a hits across all runs: ${report.summary.m1a_hits}\n`);
  if (hold) process.stdout.write(`HOLD: ${hold}\n`);
  return 0;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: Error) => {
      process.stderr.write(`${error.message}\n`);
      process.exit(2);
    },
  );
}

export { main };
