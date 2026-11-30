// R6-07 / R7-09: one LifetimeScope per Goal per host, released only when the Goal is terminal and
// every command of that Goal this host ran is accounted for (C4-DSP-08, C4-DSP-09). The scope is
// the real one: executors register launchers, processes, review scratch copies and Worker
// workspaces in it through `ctx.scope`, and the test watches each `end` and `remove`.
import { afterEach, beforeEach, expect, it } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { flushTicks, minimalUpstreamDomain, wireTestRegistry } from "./r6-helpers.js";
import { GOAL, OUTBOX, OUTBOX_B, OUTBOX_C, TASK, TASK_B } from "./r7-ids.js";
import { r7Store } from "./r7-store.js";

type Kind = "start_worker" | "stop_worker" | "run_review";
type Resource = "launcher" | "process" | "review_scratch" | "worker_workspace";
type Outcome = "done" | "retry" | "dead-confirmed" | "dead-unconfirmed";

interface Scripted {
  kind: Kind;
  outbox: string;
  task: string;
  attempts: number;
  token: string;
  registers: readonly Resource[];
  outcome: Outcome;
}

const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => {
  unhandled.push(reason);
});

beforeEach(() => {
  unhandled.length = 0;
});

afterEach(async () => {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
  expect(unhandled, "no unhandled promise rejection").toEqual([]);
});

const command = (
  kind: Kind,
  outbox: string,
  extra: Partial<Pick<Scripted, "registers" | "outcome" | "attempts" | "token" | "task">> = {},
): Scripted => ({
  kind,
  outbox,
  task: kind === "run_review" ? TASK_B : TASK,
  attempts: 1,
  token: "tok-1",
  registers: [],
  outcome: "done",
  ...extra,
});

/** What the executors of one host do with each command: register resources, then settle as scripted. */
function executorPort(timeline: string[], options: { confirmGone: (scripted: Scripted) => boolean }) {
  const run = (command: Scripted & Record<string, unknown>, ctx: { scope: { register(resource: Record<string, unknown>): void } }, entry: string) => {
    for (const type of command.registers) {
      const id = `${type}:${command.outbox}`;
      const resource: Record<string, unknown> = { type, id };
      if (type === "launcher" || type === "process") resource["end"] = () => timeline.push(`end:${id}`);
      else resource["remove"] = () => timeline.push(`remove:${id}`);
      ctx.scope.register(resource);
    }
    timeline.push(`${entry}:${command.outbox}:${command.token}`);
    if (command.outcome === "done") return Promise.resolve({ kind: "complete", drafts: [] });
    if (command.outcome === "retry") return Promise.resolve({ kind: "retry", error: "later", delay_ms: 10 });
    if (command.outcome === "dead-unconfirmed") {
      return Promise.resolve({ kind: "dead", error_code: "worker_unconfirmed", error: "cannot confirm" });
    }
    return Promise.resolve({ kind: "dead", error_code: "sandbox_unavailable", error: "box missing" });
  };
  return {
    execute(command: Scripted, ctx: { scope: { register(resource: Record<string, unknown>): void } }) {
      return run(command as Scripted & Record<string, unknown>, ctx, "execute");
    },
    recover(command: Scripted, _prior: unknown, ctx: { scope: { register(resource: Record<string, unknown>): void } }) {
      return run(command as Scripted & Record<string, unknown>, ctx, "recover");
    },
    cleanup(command: Scripted) {
      return Promise.resolve({ confirmed_gone: options.confirmGone(command) });
    },
  };
}

/** A host whose lanes hand out only what the test enqueues, and whose Goal state is whatever the test says. */
async function simpleWorld() {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  const timeline: string[] = [];
  const lanes: Record<"normal" | "stop", Scripted[]> = { normal: [], stop: [] };
  const goal: { terminal?: "finished" | "stopped" } = {};
  const writes: string[] = [];
  let stale = false;
  const port = executorPort(timeline, { confirmGone: (scripted) => scripted.outcome !== "dead-unconfirmed" });
  const host = createOrchestrationHost({
    renewLease() {},
    advanceGoal() {},
    listGoalsToAdvance() {
      return [];
    },
    writeHeartbeat() {},
    listKillPending() {
      return [];
    },
    tryLock() {
      return true;
    },
    takeOverForKill() {},
    advance() {},
    listIncompleteKills() {
      return [];
    },
    resumeKill() {},
    claim(lane: "normal" | "stop") {
      const scripted = lanes[lane].shift();
      if (scripted === undefined) return undefined;
      return {
        goalId: GOAL,
        goal_id: GOAL,
        kind: scripted.kind,
        attempts: scripted.attempts,
        outbox_id: scripted.outbox,
        claim_token: scripted.token,
        task_id: scripted.task,
        ...scripted,
      };
    },
    execute: port.execute,
    recover(command: Scripted, ctx: { scope: { register(resource: Record<string, unknown>): void } }) {
      return port.recover(command, {}, ctx);
    },
    beginSpawn() {
      return { ok: true as const };
    },
    confirmGone() {
      return true;
    },
    cleanup: port.cleanup,
    completeCommand(outboxId: string, token: string) {
      writes.push(`complete:${outboxId}:${token}`);
      return stale ? { ok: false, stale: true } : { ok: true };
    },
    failCommand(outboxId: string, token: string, failure: unknown) {
      writes.push(`fail:${outboxId}:${token}:${JSON.stringify(failure)}`);
      return { ok: true };
    },
    readGoalTerminal() {
      return goal.terminal;
    },
  });
  return {
    timeline,
    goal,
    writes,
    enqueue(...commands: Scripted[]) {
      for (const scripted of commands) lanes[scripted.kind === "stop_worker" ? "stop" : "normal"].push(scripted);
    },
    makeStale() {
      stale = true;
    },
    async settle() {
      for (let round = 0; round < 6; round += 1) {
        host.doorbell();
        await flushTicks(4);
      }
    },
    /** Every resource the Goal's scope released, sorted so the order of disposers does not matter. */
    released() {
      return timeline.filter((line) => line.startsWith("end:") || line.startsWith("remove:")).sort();
    },
  };
}

it("a Goal whose earlier stop command could not confirm its process keeps its whole scope when a later command completes and the Goal is stopped", async () => {
  const world = await simpleWorld();
  const stop = command("stop_worker", OUTBOX_B, { registers: ["process", "worker_workspace"], outcome: "dead-unconfirmed" });
  const review = command("run_review", OUTBOX_C, { registers: ["review_scratch"] });
  world.enqueue(stop);
  await world.settle();
  expect(world.writes).toEqual([
    `fail:${OUTBOX_B}:tok-1:{"dead":{"error_code":"worker_unconfirmed","error":"cannot confirm"}}`,
  ]);
  world.goal.terminal = "stopped";
  world.enqueue(review);
  await world.settle();
  expect(world.writes[1]).toBe(`complete:${OUTBOX_C}:tok-1`);
  // The review copy and the workspace stay, and the process record is not declared ended: the
  // process the stop executor could not confirm may still be running (never on dead{worker_unconfirmed}).
  expect(world.released()).toEqual([]);
});

it("a retried command keeps the Goal's scope until it is settled; the scope is then disposed once, by the Goal's terminal state", async () => {
  const world = await simpleWorld();
  const worker = command("start_worker", OUTBOX, { registers: ["process", "worker_workspace"], outcome: "retry" });
  const review = command("run_review", OUTBOX_C, { registers: ["review_scratch"] });
  world.enqueue(worker);
  await world.settle();
  // R21-05: ordinary retry backoff is host-computed (C4-DSP-03), not the executor's delay_ms 10.
  expect(world.writes).toHaveLength(1);
  expect(world.writes[0]!.startsWith(`fail:${OUTBOX}:tok-1:`)).toBe(true);
  const retryWrite = JSON.parse(world.writes[0]!.slice(world.writes[0]!.indexOf("{"))) as { retry_in_ms?: number; error?: string };
  expect(retryWrite.error).toBe("later");
  expect(retryWrite.retry_in_ms).toBeGreaterThanOrEqual(500);
  expect(retryWrite.retry_in_ms).toBeLessThanOrEqual(1_500);
  // The other command completes while the first is still pending, and the Goal is finished.
  world.goal.terminal = "finished";
  world.enqueue(review);
  await world.settle();
  expect(world.writes[1]).toBe(`complete:${OUTBOX_C}:tok-1`);
  expect(world.released()).toEqual([]);
  // The pending command comes back and is recovered: what it registered the first time is still
  // registered, so the rerun adds nothing. It settles — now, and only now, the Goal's resources
  // go, once each, and a finished Goal's workspace is deleted with them.
  const rerun = command("start_worker", OUTBOX, { attempts: 2, token: "tok-2" });
  world.enqueue(rerun);
  await world.settle();
  expect(world.writes[2]).toBe(`complete:${OUTBOX}:tok-2`);
  expect(world.released()).toEqual([
    `end:process:${OUTBOX}`,
    `remove:review_scratch:${OUTBOX_C}`,
    `remove:worker_workspace:${OUTBOX}`,
  ]);
  expect(world.timeline.filter((line) => line.startsWith("recover:"))).toEqual([`recover:${OUTBOX}:tok-2`]);
});

it("a Goal that is stopped is released when its commands are done or dead with the process confirmed gone, and its workspace is kept", async () => {
  const world = await simpleWorld();
  const worker = command("start_worker", OUTBOX, { registers: ["process", "worker_workspace"], outcome: "dead-confirmed" });
  const stop = command("stop_worker", OUTBOX_B, { registers: ["launcher"] });
  world.enqueue(worker);
  await world.settle();
  expect(world.writes).toEqual([`fail:${OUTBOX}:tok-1:{"dead":{"error_code":"sandbox_unavailable","error":"box missing"}}`]);
  world.goal.terminal = "stopped";
  world.enqueue(stop);
  await world.settle();
  expect(world.writes[1]).toBe(`complete:${OUTBOX_B}:tok-1`);
  // C4-DSP-09: launchers and processes are always ended; a stopped Goal keeps its workspace.
  expect(world.released()).toEqual([`end:launcher:${OUTBOX_B}`, `end:process:${OUTBOX}`]);
});

it("a claim the store refused as stale settles nothing here and releases nothing", async () => {
  const world = await simpleWorld();
  world.enqueue(command("start_worker", OUTBOX, { registers: ["process", "worker_workspace"] }));
  world.makeStale();
  world.goal.terminal = "finished";
  await world.settle();
  expect(world.writes).toEqual([`complete:${OUTBOX}:tok-1`]);
  expect(world.released()).toEqual([]);
});

it("a stop of the same Task that is re-activated and confirms the second time lets the stopped Goal go, and its workspace is kept", async () => {
  const world = await simpleWorld();
  const first = command("stop_worker", OUTBOX_B, { registers: ["worker_workspace"], outcome: "dead-unconfirmed" });
  const second = command("stop_worker", OUTBOX_B, { attempts: 2, token: "tok-2", registers: ["process"] });
  world.enqueue(first);
  await world.settle();
  expect(world.released()).toEqual([]);
  world.goal.terminal = "stopped";
  world.enqueue(second);
  await world.settle();
  expect(world.writes[1]).toBe(`complete:${OUTBOX_B}:tok-2`);
  // The same command's latest outcome is what counts (C4-DSP-09): the stop executor confirmed
  // the process this time, so the Goal's launchers and processes end; a stopped Goal keeps its workspace.
  expect(world.released()).toEqual([`end:process:${OUTBOX_B}`]);
});

it("a Goal that becomes terminal after its last command settled is released when the host next observes the terminal state", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const store = r7Store({
    claims: [[{ goalId: GOAL, goal_id: GOAL, kind: "start_worker", attempts: 1, outbox_id: OUTBOX, claim_token: "tok-1", task_id: TASK }]],
  });
  const timeline: string[] = [];
  const port = executorPort(timeline, { confirmGone: () => true });
  const wired = wireLiveHost({
    domain: minimalUpstreamDomain({ create: () => store }),
    registry: wireTestRegistry({
      execute(command: Record<string, unknown>, ctx: { scope: { register(resource: Record<string, unknown>): void } }) {
        timeline.push("execute");
        ctx.scope.register({ type: "worker_workspace", id: `ws:${GOAL}`, remove: () => timeline.push("remove:ws") });
        ctx.scope.register({ type: "process", id: `p:${GOAL}`, end: () => timeline.push("end:p") });
        return Promise.resolve({ kind: "complete", drafts: [] });
      },
    }),
    faults: { hit() {}, async pause() {} },
    holder: "host-r7-09",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  try {
    store.state.goalsToAdvance.push(GOAL);
    // The command settles while the Goal still works: nothing is released.
    wired.host.doorbell();
    await flushTicks(60);
    expect(store.calls.complete).toHaveLength(1);
    expect(timeline).toEqual(["execute"]);
    // The Goal finishes with no command of this host in flight. The host's next advance sees it.
    store.state.goal = { ...store.state.goal, state: "finished" };
    wired.host.doorbell();
    await flushTicks(60);
    expect([...timeline].sort()).toEqual(["end:p", "execute", "remove:ws"]);
    expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
  } finally {
    await wired.host.closeClaims();
  }
});
