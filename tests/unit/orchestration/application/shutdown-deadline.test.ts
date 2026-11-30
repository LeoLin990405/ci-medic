// R4-06: one 5s deadline and the second signal cover pause, drain, and lease release.
import { formalAllowedTools, formalDetectRunaway } from "./r6-helpers.js";
import { expect, it, vi } from "vitest";
import { importAllOrFail, importOrFail } from "../../../helpers/importOrFail.js";

const GOAL = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN = "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV";

function baseShutdown(extra: Record<string, unknown>) {
  return {
    runningCommands: ["c1"],
    stopClaiming() {},
    abortTurns() {},
    async pause() {},
    async waitTransactions() {
      return "done" as const;
    },
    releaseLeases() {},
    ...extra,
  };
}

it("settles a hanging pause on the 5s deadline and still releases leases", async () => {
  const beginShutdown = await importOrFail("src/orchestration/application/shutdown.ts", "beginShutdown");
  const calls: string[] = [];
  vi.useFakeTimers();
  try {
    const pending = beginShutdown(baseShutdown({
      pause() {
        calls.push("pause");
        return new Promise<void>(() => undefined);
      },
      waitTransactions() {
        calls.push("wait");
        return Promise.resolve("done" as const);
      },
      releaseLeases() {
        calls.push("releaseLeases");
      },
    }));
    let settled: number | "pending" = "pending";
    void pending.then((result: { exitCode: number }) => {
      settled = result.exitCode;
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.resolve();
    expect(settled).toBe(0);
    expect(calls).toContain("releaseLeases");
  } finally {
    vi.useRealTimers();
  }
});

it("settles a hanging lease release on the 5s deadline", async () => {
  const beginShutdown = await importOrFail("src/orchestration/application/shutdown.ts", "beginShutdown");
  const calls: string[] = [];
  vi.useFakeTimers();
  try {
    const pending = beginShutdown(baseShutdown({
      releaseLeases() {
        calls.push("releaseLeases");
        return new Promise<void>(() => undefined);
      },
    }));
    let settled: number | "pending" = "pending";
    void pending.then((result: { exitCode: number }) => {
      settled = result.exitCode;
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.resolve();
    expect(settled).toBe(1);
    expect(calls).toEqual(["releaseLeases"]);
  } finally {
    vi.useRealTimers();
  }
});

it("exits 130 when a second signal arrives during lease release", async () => {
  const beginShutdown = await importOrFail("src/orchestration/application/shutdown.ts", "beginShutdown");
  let mark: (() => void) | undefined;
  const pending = beginShutdown(baseShutdown({
    releaseLeases() {
      mark?.();
      return new Promise<void>(() => undefined);
    },
    signals: {
      once(_event: "SIGINT" | "SIGTERM", listener: () => void) {
        mark = listener;
      },
    },
  }));
  const outcome = await Promise.race([
    pending.then((result: { exitCode: number }) => result.exitCode),
    new Promise<string>((resolve) => {
      setTimeout(() => resolve("hung"), 200);
    }),
  ]);
  expect(outcome).toBe(130);
});

it("aborts an in-flight turn when kill or shutdown asks the gate", async () => {
  const { prepareTurn, createTurnGate } = await importAllOrFail("src/orchestration/application/turn.ts", [
    "prepareTurn",
    "createTurnGate",
  ]);
  const gate = createTurnGate();
  let signal: { aborted: boolean; reason?: string } | undefined;
  const started = await prepareTurn({
    view: {
      goal_id: GOAL,
      kill_requested: false,
      terminal: false,
      needs_turn: true,
      narrow_tools: false,
      open_turn_id: null,
      awaiting_seq: 3,
      phase: "dispatch",
      attempt: 1,
      max_tokens: 100_000,
      spent_tokens: 0,
      max_agent_turns: 4,
      spent_agent_turns: 0,
      turn_token_reserve: 60_000,
      turn_timeout_ms: 500,
      operator_kill_written: true,
      stop_reason: "",
    },
    newTurnId: TURN,
    gate,
    store: {
      withGoalTx(_goalId: string, run: (tx: { append(): void }) => void) {
        run({ append() {} });
      },
    },
    builder: {
      build() {
        return { prompt_version: "p3", system: "s", user: "u" };
      },
    },
    runtime: {
      runTurn(request: { signal?: { aborted: boolean; reason?: string } }) {
        signal = request.signal;
        return new Promise(() => undefined);
      },
    },
  });
  expect(started.started).toBe(true);
  expect(signal?.aborted).toBe(false);
  gate.abortInFlight("kill");
  expect(signal).toMatchObject({ aborted: true, reason: "kill" });
});

it("awaits the live host lease release and aborts the in-flight runTurn", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  let seen: { aborted?: boolean; reason?: string } | undefined;
  let released = false;
  const store = {
    start() {},
    dispose() {},
    claimCommands() {
      return [];
    },
    subscribe() {
      return () => undefined;
    },
    recordHeartbeat() {},
    listKillPending() { return []; },
    takeOverForKill() {},
    resumeKill() {},
    acquireLease() {
      return { epoch: 4 };
    },
    renewLease() {
      return true;
    },
    completeCommand() {},
    failCommand() {},
    withGoalTx(_goalId: string, _lease: unknown, run: (tx: {
      append(): { id: string; goal_seq: number };
      writeCursor(): void;
      writeProjection(): void;
    }) => void) {
      return run({
        append() {
          return { id: "e_01ARZ3NDEKTSV4RRFFQ69G5FBV", goal_seq: 2 };
        },
        writeCursor() {},
        writeProjection() {},
      });
    },
    withEmergencyTx(_goalId: string, run: (tx: unknown) => unknown) {
      return run({});
    },
    listGoalsToAdvance() {
      return [{ goal_id: GOAL }];
    },
    readEvents() {
      return [];
    },
    listKillPending() {
      return [];
    },
    listIncompleteKills() {
      return [];
    },
    releaseLease() {
      return new Promise<void>((resolve) => {
        setTimeout(() => {
          released = true;
          resolve();
        }, 40);
      });
    },
  };
  const wired = wireLiveHost({
    domain: {
      EventStoreFactory: {
        create() {
          return store;
        },
      },
      Goal: {
        rehydrate() {
          return {
            goal_id: GOAL,
            kill_requested: false,
            terminal: false,
            needs_turn: true,
            narrow_tools: false,
            phase: "dispatch",
            attempt: 1,
            awaiting_seq: 1,
            max_tokens: 100_000,
            spent_tokens: 0,
            max_agent_turns: 4,
            spent_agent_turns: 0,
            turn_token_reserve: 60_000,
            turn_timeout_ms: 500,
            open_turn_id: null,
            operator_kill_written: true,
            stop_reason: "",
          };
        },
      },
      step(state: unknown) { return { state, effects: [] }; },
      projection(state: unknown) { return state; },
      detectRunaway: formalDetectRunaway,
      allowedTools: formalAllowedTools,
      emergencyStop() { return []; },
      Policy: { check() { return { allow: true }; } },
      AgentRuntime: {
        runTurn(
          input: { signal?: { aborted?: boolean; reason?: string } },
          opts?: { signal?: { aborted?: boolean; reason?: string } },
        ) {
          seen = opts?.signal ?? input.signal;
          return new Promise(() => undefined);
        },
      },
      ContextBuilder: {
        build() {
          return { prompt_version: "p3", system: "s", user: "u" };
        },
      },
    },
    registry: {
      create(kind: string) {
        return {
          port: {
            kind,
            hard_deadline_ms: 15_000,
            execute() {
              return Promise.resolve({ ok: true, drafts: [] });
            },
            recover() {
              return Promise.resolve({ ok: true, drafts: [] });
            },
            cleanup() {
              return Promise.resolve({ confirmed_gone: true });
            },
          },
          dispose() {},
        };
      },
    },
    faults: { hit() {}, async pause() {} },
    holder: "host-1",
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.doorbell();
  await wired.host.tick(1_000);
  expect(seen?.aborted).toBe(false);
  const started = Date.now();
  const result = await wired.host.shutdown();
  expect(seen).toMatchObject({ aborted: true, reason: "shutdown" });
  expect(released).toBe(true);
  expect(Date.now() - started).toBeGreaterThanOrEqual(30);
  expect(result.exitCode).toBe(0);
});
