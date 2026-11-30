// R6-08 / R7-09: bounded claiming against a frozen C2 store that answers asynchronously with a
// deep backlog. The lane a host may run is what it claims: concurrent pulls share it, a pull never
// asks for zero, a backlog of one kind leaves room for the other, nothing is polled while work
// waits for a slot, a freed slot is used at once, the stop lane keeps its own capacity, and a
// retry the executor did not time goes back with a random factor.
import { afterEach, beforeEach, expect, it } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { flushTicks, minimalUpstreamDomain, wireTestRegistry } from "./r6-helpers.js";
import { GOAL, TASK } from "./r7-ids.js";

type Kind = "start_worker" | "run_review" | "stop_worker";

const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => {
  unhandled.push(reason);
});

beforeEach(() => {
  unhandled.length = 0;
});

afterEach(async () => {
  await flushTicks(6);
  expect(unhandled, "no unhandled promise rejection").toEqual([]);
});

interface Claimed {
  outboxId: string;
  token: string;
  kind: Kind;
}

/** A store with a backlog: `claimCommands` answers on a later turn, at most `limit` commands of the kind asked for. */
function backlogStore() {
  const pending: Record<Kind, string[]> = { start_worker: [], run_review: [], stop_worker: [] };
  const calls: Array<{ kind: Kind; limit: number }> = [];
  const claimed: Claimed[] = [];
  const completions: string[] = [];
  const store = {
    async start() {},
    async dispose() {},
    async claimCommands(input: { kinds: readonly string[]; limit: number }) {
      const kind = input.kinds[0] as Kind;
      calls.push({ kind, limit: input.limit });
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      const rows = pending[kind].splice(0, Math.max(0, input.limit));
      for (const outboxId of rows) claimed.push({ outboxId, token: `tok-${outboxId}`, kind });
      return rows.map((outboxId) => ({
        goalId: GOAL,
        goal_id: GOAL,
        kind,
        attempts: 1,
        outbox_id: outboxId,
        claim_token: `tok-${outboxId}`,
        task_id: TASK,
      }));
    },
    async completeCommand(outboxId: string) {
      completions.push(outboxId);
      return { ok: true };
    },
    async failCommand() {
      return { ok: true };
    },
    subscribe() {
      return () => undefined;
    },
    async recordHeartbeat() {},
    takeOverForKill() {},
    resumeKill() {},
    async acquireLease() {
      return { epoch: 1 };
    },
    async renewLease() {
      return true;
    },
    async releaseLease() {
      return true;
    },
    withGoalTx(_goalId: string, _lease: unknown, run: (tx: unknown) => unknown) {
      return run({});
    },
    withEmergencyTx(_goalId: string, run: (tx: unknown) => unknown) {
      return run({});
    },
    async listGoalsToAdvance() {
      return [];
    },
    async listKillPending() {
      return [];
    },
    async listIncompleteKills() {
      return [];
    },
    async readEvents() {
      return [];
    },
  };
  return {
    store,
    calls,
    claimed,
    completions,
    enqueue(kind: Kind, count: number, prefix: string) {
      const first = pending[kind].length + ["start_worker", "run_review", "stop_worker"].indexOf(kind) * 100;
      for (let index = 0; index < count; index += 1) pending[kind].push(`${prefix}${first + index}`);
    },
  };
}

/** Every claimed command runs until the test ends it. */
function hangingExecutors(running: Claimed[]) {
  const held: Array<(value: unknown) => void> = [];
  const start = (command: { outbox_id?: string; claim_token?: string; kind: Kind }) => {
    running.push({ outboxId: String(command.outbox_id), token: String(command.claim_token), kind: command.kind });
    return new Promise<unknown>((resolve) => {
      held.push(resolve);
    });
  };
  return {
    held,
    port: {
      execute: start,
      recover: start,
    },
  };
}

async function start(store: ReturnType<typeof backlogStore>["store"], port: Record<string, unknown>, maxWorkers: number) {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const wired = wireLiveHost({
    domain: minimalUpstreamDomain({ create: () => store }),
    registry: wireTestRegistry(port as never),
    faults: { hit() {}, async pause() {} },
    holder: "host-r7-09",
    maxWorkers,
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) throw new Error(wired.detail);
  await wired.started;
  return wired;
}

const lane = (kind: Kind): "normal" | "stop" => (kind === "stop_worker" ? "stop" : "normal");
const laneCalls = (calls: Array<{ kind: Kind; limit: number }>, which: "normal" | "stop") =>
  calls.filter((call) => lane(call.kind) === which);

it("concurrent pulls share one lane and never over-subscribe it, no pull asks for zero, and a deep backlog of one kind leaves room for the other", async () => {
  // The normal lane runs CIMEDIC_MAX_WORKERS + 2 = 4 commands.
  const world = backlogStore();
  world.enqueue("start_worker", 9, "w-");
  world.enqueue("run_review", 9, "r-");
  const running: Claimed[] = [];
  const executors = hangingExecutors(running);
  const wired = await start(world.store, executors.port, 2);
  try {
    wired.host.doorbell();
    await flushTicks(80);
    // Exactly what the lane holds was claimed and started; nothing waits in a queue behind it.
    expect(world.claimed).toHaveLength(4);
    expect(running).toHaveLength(4);
    expect(world.claimed.filter((row) => row.kind === "run_review")).toHaveLength(1);
    expect(world.claimed.filter((row) => row.kind === "start_worker")).toHaveLength(3);
    const normal = laneCalls(world.calls, "normal");
    expect(normal.length).toBeGreaterThan(0);
    expect(normal.filter((call) => call.limit <= 0)).toEqual([]);
    // The store was never asked for more than the lane holds at once.
    const asked = normal.reduce((sum, call) => sum + call.limit, 0);
    expect(asked).toBeLessThanOrEqual(4);
    // The stop lane keeps its own capacity: its poll asks for its own size while the normal lane is full.
    expect(laneCalls(world.calls, "stop").some((call) => call.limit === 4)).toBe(true);
  } finally {
    expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
  }
});

it("the last free slot is still claimed from, a full lane is not polled while work waits, and a freed slot is used at once", async () => {
  // The normal lane runs 2 commands.
  const world = backlogStore();
  world.enqueue("start_worker", 5, "w-");
  const running: Claimed[] = [];
  const executors = hangingExecutors(running);
  const wired = await start(world.store, executors.port, 0);
  try {
    wired.host.doorbell();
    await flushTicks(80);
    // Both kinds are asked for before the first pull fixes its size, each pull leaves the other a
    // slot, and a pull that comes back empty hands its slot on: the lane is full after one doorbell.
    expect(world.claimed).toHaveLength(2);
    expect(running).toHaveLength(2);
    const normal = laneCalls(world.calls, "normal");
    expect(normal.filter((call) => call.limit <= 0)).toEqual([]);
    // The lane is full with a backlog behind it: doorbells and ticks poll nothing for this lane.
    const polls = laneCalls(world.calls, "normal").length;
    wired.host.doorbell();
    await wired.host.tick(10_000);
    wired.host.doorbell();
    await wired.host.tick(10_100);
    expect(laneCalls(world.calls, "normal")).toHaveLength(polls);
    // One command settles: its slot is used for the waiting backlog without another doorbell.
    executors.held[0]?.({ kind: "complete", drafts: [] });
    await flushTicks(80);
    expect(world.completions).toHaveLength(1);
    expect(world.claimed).toHaveLength(3);
    expect(running).toHaveLength(3);
  } finally {
    expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
  }
});

it("a stop command is claimed on its own lane while the normal lane is full", async () => {
  const world = backlogStore();
  world.enqueue("start_worker", 6, "w-");
  const running: Claimed[] = [];
  const executors = hangingExecutors(running);
  const wired = await start(world.store, executors.port, 2);
  try {
    wired.host.doorbell();
    await flushTicks(80);
    expect(running).toHaveLength(4);
    world.enqueue("stop_worker", 1, "s-");
    wired.host.doorbell();
    await flushTicks(80);
    expect(running.filter((row) => row.kind === "stop_worker")).toEqual([
      { outboxId: "s-200", token: "tok-s-200", kind: "stop_worker" },
    ]);
    expect(running).toHaveLength(5);
  } finally {
    expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
  }
});

it("a retry the executor did not time goes back with min(30 s, 1 s × 2^(attempts−1)) × U(0.5, 1.5): the random factor is really random", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  const RETRIES = 160;
  const delays: number[] = [];
  let issued = 0;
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
      if (lane !== "normal" || issued >= RETRIES) return undefined;
      issued += 1;
      return { goalId: GOAL, kind: "start_worker", attempts: 1, outbox_id: `o_${issued}`, claim_token: `t_${issued}`, task_id: TASK };
    },
    execute() {
      return Promise.resolve({ kind: "retry", error: "later" });
    },
    recover() {
      return Promise.resolve({ kind: "retry", error: "later" });
    },
    confirmGone() {
      return true;
    },
    failCommand(_outboxId: string, _token: string, failure: { retry_in_ms?: number }) {
      delays.push(failure.retry_in_ms ?? -1);
      return { ok: true };
    },
  });
  for (let round = 0; round < 400 && delays.length < RETRIES; round += 1) {
    host.doorbell();
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
  }
  expect(delays).toHaveLength(RETRIES);
  // The first attempt's base is 1 s, so every delay lies in [500, 1500).
  expect(Math.min(...delays)).toBeGreaterThanOrEqual(500);
  expect(Math.max(...delays)).toBeLessThan(1500);
  expect(new Set(delays).size).toBeGreaterThan(140);
  const mean = delays.reduce((sum, value) => sum + value, 0) / delays.length;
  expect(mean).toBeGreaterThan(850);
  expect(mean).toBeLessThan(1150);
});
