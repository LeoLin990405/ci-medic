// The job a fresh process runs for C5-CTX-06a ("中间重启进程") and C5-SCR-03a [two-processes]
// ("两个独立进程"). The parent test writes `job.json` into a temporary directory and starts a
// separate vitest instance there (harness.ts `runInFreshProcess`); this module reads the job, calls
// the system through the same harness as every other case and writes `output.json`.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { aTurnRequest } from "./build.js";
import { createFakeGoalView, createFakePrompts, createFakeTurnIndex, type GoalViewData } from "./fakes.js";
import { build, buildArgs, contextBuilder, createRuntime, runTurn } from "./harness.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

export async function runChildJob(): Promise<void> {
  const dir = process.env.C5_CHILD_JOB_DIR;
  if (!dir) throw new Error("C5_CHILD_JOB_DIR is not set");
  const job = JSON.parse(readFileSync(join(dir, "job.json"), "utf8")) as Json;
  let output: Json;
  if (job.kind === "scripted-turn") {
    const h = await createRuntime({
      script: job.script,
      noScriptPath: job.noScriptPath === true,
      deps: { turnIndex: createFakeTurnIndex({ startedBefore: job.startedBefore ?? 0, target: job.target }) },
      config: job.config,
    });
    const turn = await runTurn(h, job.request ?? aTurnRequest());
    output = { result: turn.result };
  } else if (job.kind === "context-build") {
    const goals = (job.goals ?? []) as GoalViewData[];
    const goalView = createFakeGoalView(goals[0] ?? {});
    for (const g of goals.slice(1)) goalView.addGoal(g);
    const builder = await contextBuilder({ goalView, prompts: job.prompts ? createFakePrompts(job.prompts) : undefined });
    output = { context: await build(builder, { ...buildArgs(), ...(job.args ?? {}) }) };
  } else if (job.kind === "ping") {
    output = { pong: true, pid: process.pid }; // plumbing check of the fresh-process runner; touches no product code
  } else {
    throw new Error(`unknown child job ${String(job.kind)}`);
  }
  writeFileSync(join(dir, "output.json"), JSON.stringify(output));
}
