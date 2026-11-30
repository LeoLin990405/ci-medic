// R7-10: shutdown gates, promise drain, unhandled rejections, and dirfd-pinned fault pause markers.
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../../helpers/importOrFail.js";
import { delayed, flushTicks, minimalUpstreamDomain, wireTestRegistry } from "./r6-helpers.js";

const unhandled: unknown[] = [];
beforeEach(() => {
  unhandled.length = 0;
  process.on("unhandledRejection", (reason) => {
    unhandled.push(reason);
  });
});
afterEach(async () => {
  await flushTicks(4);
  expect(unhandled, "no unhandled promise rejection").toEqual([]);
});

it("dispose runs only after releaseLease when shutdown completes", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const order: string[] = [];
  const store = {
    async start() {
      order.push("start");
    },
    async dispose() {
      order.push("dispose");
    },
    async claimCommands() {
      return [];
    },
    subscribe() {
      return () => {
        order.push("unsub");
      };
    },
    async recordHeartbeat() {},
    takeOverForKill() {},
    resumeKill() {},
    async acquireLease(goalId: string) {
      order.push(`acquire:${goalId}`);
      return delayed({ epoch: 1 });
    },
    async renewLease() {
      return true;
    },
    async releaseLease(goalId: string) {
      order.push(`release:${goalId}`);
      return delayed(true);
    },
    async completeCommand() {
      return { ok: true };
    },
    async failCommand() {
      return { ok: true };
    },
    withGoalTx(_goalId: string, _lease: unknown, run: (tx: unknown) => unknown) {
      return delayed(run({}));
    },
    withEmergencyTx(_goalId: string, _lease: unknown, run: (tx: unknown) => unknown) {
      return delayed(run({}));
    },
    async listGoalsToAdvance() {
      return delayed([{ goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV" }]);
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
  const wired = wireLiveHost({
    domain: minimalUpstreamDomain({ create: () => store }),
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-r6-09",
    maxWorkers: 1,
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.tick(0);
  await flushTicks(10);
  await wired.host.shutdown();
  await flushTicks(6);
  const releaseIndex = order.findIndex((line) => line.startsWith("release:"));
  const disposeIndex = order.indexOf("dispose");
  const unsubIndex = order.indexOf("unsub");
  expect(releaseIndex).toBeGreaterThanOrEqual(0);
  expect(disposeIndex).toBeGreaterThan(releaseIndex);
  expect(unsubIndex).toBeGreaterThanOrEqual(0);
  expect(unsubIndex).toBeLessThan(disposeIndex);
});

it("the first shutdown signal closes claims, advance, and turn entry before new work starts", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  let claims = 0;
  const store = {
    async start() {},
    async dispose() {},
    claimCommands() {
      claims += 1;
      if (claims > 1) return [];
      return [{
        goalId: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        kind: "start_worker",
        attempts: 1,
        outbox_id: "o_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        claim_token: "tok-1",
        task_id: "t_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      }];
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
    async completeCommand() {
      return { ok: true };
    },
    async failCommand() {
      return { ok: true };
    },
    withGoalTx(_g: string, _l: unknown, run: (tx: unknown) => unknown) {
      return run({});
    },
    withEmergencyTx(_g: string, _l: unknown, run: (tx: unknown) => unknown) {
      return run({});
    },
    async listGoalsToAdvance() {
      return [{ goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV" }];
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
  const wired = wireLiveHost({
    domain: minimalUpstreamDomain({ create: () => store }),
    registry: wireTestRegistry({
      execute() {
        return new Promise(() => undefined);
      },
    }),
    faults: { hit() {}, async pause() {} },
    holder: "host-r7-10",
    maxWorkers: 1,
    storeKind: "fake",
    storeConfig: {},
  });
  if (!wired.ok) return;
  await wired.started;
  wired.host.doorbell();
  await flushTicks(4);
  const pulled = claims;
  await wired.host.shutdown();
  wired.host.doorbell();
  await flushTicks(4);
  expect(claims).toBe(pulled);
});

it("calls releaseLeases after drain timeout even when waitTransactions never finishes", async () => {
  const { beginShutdown } = await importAllOrFail("src/orchestration/application/shutdown.ts", ["beginShutdown"]);
  let released = false;
  const result = await beginShutdown({
    runningCommands: [],
    stopClaiming() {},
    abortTurns() {},
    pause: async () => {},
    waitTransactions: async () => {
      await new Promise<"done">(() => {});
      return "done";
    },
    releaseLeases: async () => {
      released = true;
    },
  });
  expect(released).toBe(true);
  expect(result.exitCode).toBe(0);
}, 15_000);

it("returns exitCode 0 when drain and lease release both succeed", async () => {
  const { beginShutdown } = await importAllOrFail("src/orchestration/application/shutdown.ts", ["beginShutdown"]);
  const result = await beginShutdown({
    runningCommands: [],
    stopClaiming() {},
    abortTurns() {},
    pause: async () => {},
    waitTransactions: async () => "done",
    releaseLeases: async () => {},
  });
  expect(result.exitCode).toBe(0);
});

it("waits for in-flight store work before releaseLease and swallows background rejections", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const goalId = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const released: string[] = [];
  const store = {
    async start() {},
    async dispose() {},
    claimCommands() {
      return [];
    },
    subscribe() {
      return () => undefined;
    },
    async recordHeartbeat() {
      return new Promise<unknown>(() => {});
    },
    takeOverForKill() {},
    resumeKill() {},
    async acquireLease(id: string) {
      return { epoch: 4 };
    },
    async renewLease() {
      return true;
    },
    async releaseLease(id: string) {
      released.push(id);
      return true;
    },
    async completeCommand() {
      return { ok: true };
    },
    async failCommand() {
      return { ok: true };
    },
    withGoalTx(_g: string, _l: unknown, run: (tx: unknown) => unknown) {
      return run({});
    },
    withEmergencyTx(_g: string, _l: unknown, run: (tx: unknown) => unknown) {
      return run({});
    },
    async listGoalsToAdvance() {
      return [{ goal_id: goalId }];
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
  const wired = wireLiveHost({
    domain: minimalUpstreamDomain({ create: () => store }),
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-r8-02",
    maxWorkers: 1,
    storeKind: "fake",
    storeConfig: {},
  });
  if (!wired.ok) return;
  await wired.started;
  wired.host.tick(10_000);
  await flushTicks(4);
  const result = await wired.host.shutdown();
  await flushTicks(4);
  expect(released).toEqual([goalId]);
  expect(result).toMatchObject({ exitCode: 0 });
}, 20_000);

it("faults pause writes markers through the pinned cwd, not through a replaced path", async () => {
  const { createFaultsFactory } = await importAllOrFail("src/orchestration/application/factories/faults-factory.ts", ["createFaultsFactory"]);
  const { existsSync } = await import("node:fs");
  const pauseDir = mkdtempSync(join(tmpdir(), "fault-pause-"));
  const moved = `${pauseDir}.moved`;
  try {
    const factory = createFaultsFactory({ nodeEnv: "test" });
    const faults = factory.create("env", { pauseDir }).port;
    const point = "disp.between_recheck_and_release";
    const paused = faults.pause(point);
    await new Promise<void>((resolve) => setImmediate(resolve));
    renameSync(pauseDir, moved);
    mkdtempSync(pauseDir);
    const release = join(moved, `${point}.release`);
    writeFileSync(release, "x");
    await paused;
    expect(existsSync(join(moved, `${point}.waiting`))).toBe(true);
    expect(existsSync(join(pauseDir, `${point}.waiting`))).toBe(false);
  } finally {
    rmSync(moved, { recursive: true, force: true });
    try {
      rmSync(pauseDir, { recursive: true, force: true });
    } catch {
      // already moved
    }
  }
});

it("settleTurn is async and awaits dueTimers on frozen tx", async () => {
  const { settleTurn } = await importAllOrFail("src/orchestration/application/turn.ts", ["settleTurn"]);
  let dueCalled = false;
  const outcome = settleTurn({
    view: {
      goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      kill_requested: false,
      terminal: false,
      needs_turn: false,
      narrow_tools: false,
      open_turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      awaiting_seq: 1,
      phase: "dispatch",
      attempt: 1,
      max_tokens: 1,
      spent_tokens: 0,
      max_agent_turns: 1,
      spent_agent_turns: 0,
      turn_token_reserve: 1,
      turn_timeout_ms: 1,
      operator_kill_written: false,
      stop_reason: "",
    },
    turnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    result: { kind: "decision", decision: { tool: "finish" }, usage: { input_tokens: 0, output_tokens: 0 } },
    store: {
      async withGoalTx(_goalId: string, run: (tx: { dueTimers?: () => Promise<unknown[]>; readState: () => unknown }) => void | Promise<void>) {
        await run({
          async dueTimers() {
            dueCalled = true;
            return delayed([]);
          },
          readState() {
            return { lease_valid: true, open_turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV", kill_requested: false, terminal: false };
          },
          append() {},
        });
      },
    },
    step: () => ({ state: {}, effects: [] }),
    policy: { check: () => ({ allow: true, flags: [] }) },
  });
  expect(outcome).toBeInstanceOf(Promise);
  await outcome;
  expect(dueCalled).toBe(true);
});