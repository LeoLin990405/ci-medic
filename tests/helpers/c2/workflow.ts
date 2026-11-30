import { expect } from "vitest";
import {
  draft,
  enqueuedDraft,
  finishedDraft,
  newKillId,
  newRequest,
  newTask,
  receivedDraft,
  reviewPayload,
  startPayload,
  stopPayload,
  stoppedAtSubmission,
  stoppedDraft,
  taskCreatedDraft,
  type Bound,
} from "./builders.js";
import type { Any, Ctx } from "./store.js";

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export const outboxId = (row: Any): string => row.outbox_id ?? row.id;
export const eventRows = async (store: Any, goalId: string): Promise<Any[]> => (await store.readSnapshot(goalId)).events;

export interface ErrorInfo {
  error: Any;
  name: string;
  code: string;
  text: string;
}

export function errorText(error: Any): string {
  const seen = new Set<Any>();
  const visit = (value: Any): Any => {
    if (!value || typeof value !== "object" || seen.has(value)) return value;
    seen.add(value);
    const out: Any = {};
    for (const key of ["name", "code", "message", "goal_id", "task_id", "outbox_id", "kill_id", "idem_key", "path", "errors", "commit_unknown", "partial", "unreferenced_full"]) {
      if (value[key] !== undefined) out[key] = value[key];
    }
    if (value.cause) out.cause = visit(value.cause);
    return out;
  };
  return JSON.stringify(visit(error));
}

export async function failure(fn: () => unknown): Promise<ErrorInfo> {
  try {
    await fn();
  } catch (error) {
    const e = error as Any;
    return { error: e, name: e?.name ?? "", code: e?.code ?? e?.name ?? "", text: errorText(e) };
  }
  throw new Error("assertion: expected the operation to fail");
}

export async function expectFailure(name: string | RegExp, fn: () => unknown): Promise<ErrorInfo> {
  const info = await failure(fn);
  const actual = `${info.name} ${info.code} ${info.text}`;
  if (typeof name === "string") expect(actual).toContain(name);
  else expect(actual).toMatch(name);
  return info;
}

export interface GoalFixture {
  ctx: Ctx;
  store: Any;
  id: string;
  goal: Any;
  root: Any;
  cause: string;
  lease: { holder: string; epoch: number };
}

export interface GoalOptions {
  maxActive?: number;
  externalRef?: string;
  requestHash?: string;
  evidence?: string[];
  artifacts?: Array<{ kind: "ci_log" | "worker_output"; sha256: string }>;
  stopped?: boolean;
  audit?: Any;
  maxWorkerRuns?: number;
}

export async function makeGoal(ctx: Ctx, o: GoalOptions = {}): Promise<GoalFixture> {
  const draft = receivedDraft({
    externalRef: o.externalRef,
    requestHash: o.requestHash,
    evidence: o.evidence,
    maxWorkerRuns: o.maxWorkerRuns,
  });
  const result = await ctx.store.createGoal(
    {
      draft,
      artifacts: o.artifacts ?? [],
      ...(o.audit ? { audit: o.audit } : {}),
      ...(o.stopped ? { stopped_draft: stoppedAtSubmission() } : {}),
    },
    { max_active: o.maxActive ?? 100 },
  );
  const id = result.goal.id;
  const root = result.events[0];
  const leaseResult = await ctx.store.acquireLease(id, "host-a", 60_000);
  expect(leaseResult, "the test host acquires the new Goal").not.toBeNull();
  return {
    ctx,
    store: ctx.store,
    id,
    goal: result.goal,
    root,
    cause: root.id,
    lease: { holder: "host-a", epoch: leaseResult.epoch },
  };
}

export async function inTx<T>(g: GoalFixture, fn: (tx: Any) => T | Promise<T>, lease = g.lease): Promise<T> {
  return g.store.withGoalTx(g.id, lease, fn);
}

export async function append(g: GoalFixture, drafts: Any[], projection?: Any): Promise<Any[]> {
  return inTx(g, async (tx) => {
    const rows = await tx.appendEvents(drafts);
    if (projection) await tx.updateGoalProjection(projection);
    return rows;
  });
}

export async function finish(g: GoalFixture, stopped = false, reason = "kill_switch"): Promise<void> {
  if (stopped) await append(g, [stoppedDraft(g.cause, reason)], { state: "stopped", stop_reason: reason, needs_turn: false });
  else await append(g, [finishedDraft(g.cause)], { state: "finished", outcome: "fixed", needs_turn: false });
}

export interface CommandFixture extends Bound {
  row: Any;
  kind: "start_worker" | "stop_worker" | "run_review";
  idemKey: string;
  goal: GoalFixture;
}

export async function makeCommand(
  g: GoalFixture,
  kind: "start_worker" | "stop_worker" | "run_review" = "start_worker",
  task = newTask(),
  targets: string[] = [],
): Promise<CommandFixture> {
  const role = kind === "run_review" ? "reviewer" : "worker";
  const idemKey = `${kind}:${task}${kind === "stop_worker" && task.endsWith(":kill") ? "" : ""}`;
  const payload = kind === "start_worker" ? startPayload(task) : kind === "run_review" ? reviewPayload(task, targets.length ? targets : [newTask()]) : stopPayload(task.replace(/:kill$/, ""), task.endsWith(":kill") ? "kill" : "stop");
  const row = await inTx(g, async (tx) => {
    if (kind !== "stop_worker") {
      await tx.appendEvents([taskCreatedDraft(task.replace(/:kill$/, ""), g.cause, role)]);
      await tx.upsertTaskProjection({
        id: task.replace(/:kill$/, ""), goal_id: g.id, role, step_id: null, plan_version: 0,
        executor: role === "worker" ? "mock" : "review", objective: "fix the off-by-one", scope_globs: ["src/**"],
        state: "pending", attempt: 1, retry_of: null, result: null, failure: null,
      });
    }
    return tx.enqueueCommand({ kind, task_id: task.replace(/:kill$/, ""), payload, idem_key: idemKey });
  });
  const id = outboxId(row);
  return { row, goal: g, kind, idemKey, task: task.replace(/:kill$/, ""), outbox: id, cause: g.cause };
}

export async function makeStop(g: GoalFixture, task: string, kill = false, reason: "kill" | "timeout" | "stop" = kill ? "kill" : "stop"): Promise<CommandFixture> {
  const idemKey = `stop_worker:${task}${kill ? ":kill" : ""}`;
  const row = await inTx(g, (tx) => tx.enqueueCommand({ kind: "stop_worker", task_id: task, payload: stopPayload(task, reason), idem_key: idemKey }));
  return { row, goal: g, kind: "stop_worker", idemKey, task, outbox: outboxId(row), cause: g.cause };
}

export async function claim(c: CommandFixture | Any, holder = "host-a", leaseMs = 60_000): Promise<Any> {
  const store = c.goal ? c.goal.store : c.store;
  const kind = c.kind;
  const rows = await store.claimCommands({ holder, kinds: [kind], limit: 100, lease_ms: leaseMs });
  const row = rows.find((r: Any) => outboxId(r) === c.outbox);
  expect(row, `claim ${c.outbox}`).toBeTruthy();
  return row;
}

export async function claimKind(store: Any, kind: string, holder = "host-a", leaseMs = 60_000, limit = 100): Promise<Any[]> {
  return store.claimCommands({ holder, kinds: [kind], limit, lease_ms: leaseMs });
}

export function bound(c: CommandFixture, claimed?: Any): Bound {
  return { task: c.task, outbox: c.outbox, cause: c.cause, token: claimed?.claim_token };
}

export async function begin(c: CommandFixture, claimed: Any): Promise<Any> {
  return c.goal.store.beginSpawn(c.outbox, claimed.claim_token);
}

export async function readCommand(c: CommandFixture): Promise<Any> {
  return c.goal.store.getCommand(c.outbox);
}

export async function audit(killId = newKillId()) {
  return { role: "operator", action: "kill_goal", target: "*", request_id: newRequest(), kill_id: killId };
}

export function killArgs(goalId: string, actor = "operator:operator") {
  const killId = newKillId();
  const requestId = newRequest();
  return { goalId, actor, killId, options: { request_id: requestId, audit: { role: actor.split(":")[1], action: goalId === "*" ? "kill_global" : "kill_goal", target: goalId, request_id: requestId, kill_id: killId } } };
}

export async function findEvent(store: Any, goalId: string, type: string): Promise<Any[]> {
  return (await eventRows(store, goalId)).filter((e) => e.type === type);
}

export async function eventCount(store: Any, goalId: string): Promise<number> {
  return (await eventRows(store, goalId)).length;
}

export async function tableCount(ctx: Ctx, table: string): Promise<number> {
  const allowed = new Set(["goals", "events", "tasks", "outbox", "timers", "cursors", "operator_audit", "artifacts", "artifact_refs", "schema_migrations", "kill_requests", "kill_request_goals", "event_deliveries", "dead_letters", "blob_leases", "goal_leases"]);
  if (!allowed.has(table)) throw new Error(`unknown inspection table ${table}`);
  return ctx.db.count(`SELECT count(*) FROM ${table}`);
}

export async function expectEventTypes(store: Any, goalId: string, types: string[]): Promise<void> {
  expect((await eventRows(store, goalId)).map((e) => e.type)).toEqual(types);
}

export { draft, enqueuedDraft, newKillId, newRequest, newTask, stoppedDraft };
