// R6-02: async frozen EventStore loop, renewLease TTL, async tx bridge kill reads.
import { expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../../helpers/importOrFail.js";
import { delayed, flushTicks, minimalUpstreamDomain, wireTestRegistry } from "./r6-helpers.js";
import { baseAsyncStore } from "./r6-store-stub.js";
import { aGoalCmd } from "../../../helpers/c3/defaults.js";
import { DEPS } from "../../../helpers/c3/sut.js";

const GOAL = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

it("passes GOAL_LEASE_MS as the fourth renewLease argument", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const renewArgs: unknown[] = [];
  const store = baseAsyncStore({
    async renewLease(...args: unknown[]) {
      renewArgs.push(...args);
      return true;
    },
    async listGoalsToAdvance() {
      return delayed([{ goal_id: GOAL }]);
    },
  });
  const wired = wireLiveHost({
    domain: minimalUpstreamDomain({
      create: () => store,
    }),
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-r6-02",
    maxWorkers: 1,
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  // The first poll takes the lease; a later poll, answered asynchronously, renews it.
  wired.host.tick(0);
  await flushTicks(12);
  expect(renewArgs).toEqual([]);
  wired.host.tick(1_000);
  await flushTicks(12);
  await wired.host.shutdown();
  expect(renewArgs.some((_, index, all) => all[index + 3] === 30_000)).toBe(true);
});

it("frozen-store-bridge observes async readGoal kill_requested inside tx", async () => {
  const { createFrozenAdvanceStore } = await importAllOrFail(
    "src/orchestration/application/frozen-store-bridge.ts",
    ["createFrozenAdvanceStore"],
  );
  let killSeen = false;
  const store = {
    withGoalTx(_goalId: string, _lease: unknown, run: (tx: { readGoal: () => Promise<{ kill_requested: boolean }>; appendEvents: (rows: unknown[]) => Promise<unknown[]> }) => unknown) {
      const tx = {
        async readGoal() {
          return delayed({ kill_requested: true });
        },
        async appendEvents() {
          return [];
        },
      };
      return run(tx);
    },
  };
  const adapter = createFrozenAdvanceStore(store, { holder: "h", epoch: 1 });
  await Promise.resolve(
    adapter.withGoalTx(GOAL, (tx) => {
      killSeen = tx.killRequested() === true;
    }),
  );
  expect(killSeen).toBe(true);
});

it("wires live host ports module for async store integration", async () => {
  const { buildLiveHostPorts, createLiveHostPorts } = await importAllOrFail(
    "src/orchestration/application/live-host-ports.ts",
    ["buildLiveHostPorts", "createLiveHostPorts"],
  );
  expect(typeof buildLiveHostPorts).toBe("function");
  expect(createLiveHostPorts).toBe(buildLiveHostPorts);
});

it("normal projection bridge omits absent values, preserves false and task census, and keeps terminal stop enums", async () => {
  const { createFrozenAdvanceStore } = await importAllOrFail(
    "src/orchestration/application/frozen-store-bridge.ts",
    ["createFrozenAdvanceStore"],
  );
  const { Goal, projection } = await importAllOrFail("src/orchestration/index.ts", ["Goal", "projection"]);
  const created = Goal.create(aGoalCmd(), DEPS);
  if (!created.ok) throw new Error(`invalid C3 goal fixture: ${JSON.stringify(created.errors)}`);
  const received = {
    ...created.draft,
    id: "e_01JD0000000000000000000001",
    goal_id: GOAL,
    goal_seq: 1,
    ts: "2026-11-30T00:00:00.000Z",
  };
  const initial = projection(Goal.rehydrate([received], DEPS));
  expect(initial).toMatchObject({ state: "classify", size: null, outcome: null, stop_reason: null });

  const killed = {
    id: "e_01JD0000000000000000000002",
    goal_id: GOAL,
    goal_seq: 2,
    ts: "2026-11-30T00:00:01.000Z",
    type: "operator.kill",
    v: 1,
    actor: "operator:operator",
    task_id: null,
    causation_id: received.id,
    idem_key: "kill:fixture",
    payload: { scope: "goal", request_id: "r_fixture", kill_id: "kill_fixture" },
  };
  const terminal = projection(Goal.rehydrate([received, killed], DEPS));
  expect(terminal).toMatchObject({ state: "stopped", stop_reason: "kill_switch", needs_turn: false });

  const patches: Any[] = [];
  const taskWrites: Any[] = [];
  const adapter = createFrozenAdvanceStore(baseAsyncStore({
    async withGoalTx(_goalId: string, _lease: unknown, run: (tx: Any) => Any) {
      return run({
        async readGoal() { return { kill_requested: false }; },
        async updateGoalProjection(patch: Any) { patches.push(patch); },
        async upsertTaskProjection(task: Any) { taskWrites.push(task); },
        async appendEvents() { return []; },
      });
    },
  }), { holder: "host-projection-test", epoch: 1 });

  const census = {
    task_id: "t_fixture",
    role: "worker",
    state: "running",
    attempt: 1,
    retired: false,
  };
  await adapter.withGoalTx(GOAL, (tx: Any) => tx.writeProjection({
    ...initial,
    needs_turn: false,
    tasks: [census],
  }, "normal"));
  await adapter.withGoalTx(GOAL, (tx: Any) => tx.writeProjection(terminal, "normal"));

  expect(patches[0]).toMatchObject({
    state: "classify",
    spent: initial.spent,
    needs_turn: false,
    projection_source: "normal",
  });
  expect(taskWrites).toEqual([census]);
  expect(patches[1]).toMatchObject({
    state: "stopped",
    stop_reason: "kill_switch",
    needs_turn: false,
    projection_source: "normal",
  });
  expect(patches[1]).not.toHaveProperty("outcome");
  expect(patches[0]).not.toHaveProperty("size");
  expect(patches[0]).not.toHaveProperty("outcome");
  expect(patches[0]).not.toHaveProperty("stop_reason");
});
