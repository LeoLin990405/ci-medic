// GIVEN states of the kill scenarios (specs/kill.md), built only through the formal entries:
// `POST /v1/goals`, the C4 loops with the fake executors, C4's pause points and the store.
import { aSubmitBody, idemKey } from "./harness.js";
import { PAUSE, type PauseDir } from "./hooks.js";
import { eventsOf, runStoryline, submit, waitForEvents, type ExecutorPlans, type Storyline } from "./givens.js";
import type { ControlPlane } from "./assembly.js";
import type { EnvTokens } from "../builders.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export interface Running {
  id: string;
  taskId: string;
  outboxId: string;
  pgid: number | null;
  started: Any;
}

const created = async (cp: ControlPlane, tokens: EnvTokens, key?: string): Promise<string> => {
  const res = await submit(cp, tokens, aSubmitBody(), key ?? idemKey(1 + Math.floor(Math.random() * 1e8), "kill"));
  if (res.status !== 201) throw new Error(`submission answered ${res.status}: ${res.raw.slice(0, 300)}`);
  return String(res.body.id);
};

const running = (events: Any[]): Running | null => {
  const started = events.filter((e) => e.type === "worker.started").at(-1);
  if (!started) return null;
  return {
    id: String(started.goal_id),
    taskId: String(started.payload.task_id),
    outboxId: String(started.payload.outbox_id),
    pgid: started.payload.handle?.pgid ?? null,
    started,
  };
};

/** A Goal in `working` whose Worker process runs (cooperative, or stubborn). */
export async function runningWorker(
  cp: ControlPlane,
  tokens: EnvTokens,
  plans: ExecutorPlans,
  opts: { mode?: "cooperative" | "stubborn"; key?: string; timeoutMs?: number } = {},
): Promise<Running> {
  const id = await created(cp, tokens, opts.key);
  plans.forGoal(id, { worker: { mode: opts.mode ?? "cooperative" } });
  await cp.startScheduler();
  const events = await waitForEvents(cp, id, (list) => list.some((e) => e.type === "worker.started"), "worker.started", opts.timeoutMs ?? 60_000);
  return running(events) as Running;
}

/** A Goal whose `start_worker` is claimed but not spawned: the dispatcher waits at C4's `disp.after_claim`. */
export async function claimedUnspawned(cp: ControlPlane, tokens: EnvTokens, plans: ExecutorPlans, pause: PauseDir): Promise<{ id: string; taskId: string }> {
  const id = await created(cp, tokens);
  plans.forGoal(id, {});
  await cp.startScheduler();
  await pause.wait(PAUSE.dispAfterClaim, 60_000);
  const task = (await eventsOf(cp, id)).find((e) => e.type === "task.created");
  return { id, taskId: String(task?.payload.task_id) };
}

/** A Goal in `classify`: no scheduler has advanced it, so it has no Task. */
export const inClassify = (cp: ControlPlane, tokens: EnvTokens): Promise<string> => created(cp, tokens);

/** A `finished(fixed)` Goal whose Workers all exited. */
export const finishedClean = (cp: ControlPlane, tokens: EnvTokens, plans: ExecutorPlans): Promise<Storyline> =>
  runStoryline(cp, tokens, plans, { scenario: "off-by-one", timeoutMs: 180_000 });

/**
 * A Goal already `stopped(worker_timeout)` whose stubborn Worker received the SIGTERM of a normal
 * stop and is still running (inside the 5 s grace of that stop). The assembly needs
 * `limitsOverride: { worker_timeout_ms: 1000 }`.
 */
export async function stoppedWithLiveStubborn(cp: ControlPlane, tokens: EnvTokens, plans: ExecutorPlans): Promise<Running> {
  const id = await created(cp, tokens);
  plans.forGoal(id, { worker: { mode: "stubborn" } });
  await cp.startScheduler();
  const events = await waitForEvents(
    cp,
    id,
    (list) => {
      const stopped = list.some((e) => e.type === "goal.stopped" && e.payload.reason === "worker_timeout");
      const current = running(list);
      if (!stopped || !current) return false;
      const exited = list.some((e) => e.type === "worker.exited" && e.payload.task_id === current.taskId);
      const normalStop = list.some((e) => e.type === "outbox.enqueued" && e.payload.idem_key === `stop_worker:${current.taskId}`);
      return !exited && normalStop;
    },
    "goal.stopped(worker_timeout) with a live stubborn worker under a normal stop",
    120_000,
  );
  return running(events) as Running;
}

/** A Goal whose review is running (the fake review executor holds its `run_review` until stopped). */
export async function reviewing(cp: ControlPlane, tokens: EnvTokens, plans: ExecutorPlans): Promise<{ id: string; reviewTaskId: string }> {
  const id = await created(cp, tokens);
  plans.forGoal(id, { review: { result: "cancelled", hold: true } });
  await cp.startScheduler();
  const events = await waitForEvents(cp, id, (list) => list.some((e) => e.type === "review.started"), "review.started", 120_000);
  const reviewStarted = events.find((e) => e.type === "review.started");
  return { id, reviewTaskId: String(reviewStarted?.payload.task_id) };
}

/** The `outbox.enqueued` events of a command key (each enqueue appends one). */
export const enqueuesOfKey = (events: Any[], key: string): Any[] =>
  events.filter((e) => e.type === "outbox.enqueued" && e.payload.idem_key === key);

/** The `operator.kill` events of a Goal. */
export const killsOf = (events: Any[]): Any[] => events.filter((e) => e.type === "operator.kill");

/** Events appended after the `operator.kill` of a Goal (the kill itself included first). */
export const afterKill = (events: Any[]): Any[] => {
  const index = events.findIndex((e) => e.type === "operator.kill");
  return index < 0 ? [] : events.slice(index + 1);
};

export interface ReportRow {
  task: string;
  kind: string;
  workspace: string;
  process: string;
  state: string;
}

/** Rows of the `task | kind | workspace | process | state` table the kill report prints. */
export function reportRows(text: string): ReportRow[] {
  const all = text.split("\n");
  const header = all.findIndex((l) => /task\s*\|\s*kind\s*\|\s*workspace\s*\|\s*process\s*\|\s*state/.test(l));
  if (header < 0) throw new Error(`the kill report prints no table header:\n${text}`);
  return all
    .slice(header + 1)
    .filter((l) => l.includes("|"))
    .map((l) => {
      const cells = l.split("|").slice(1, -1).map((c) => c.trim());
      return { task: cells[0] ?? "", kind: cells[1] ?? "", workspace: cells[2] ?? "", process: cells[3] ?? "", state: cells[4] ?? "" };
    })
    .filter((row) => row.task !== "");
}
