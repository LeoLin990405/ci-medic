// Host wiring: doorbell claims, an invalid registry exits 78, and a real child exits 130.
import { formalAllowedTools, formalDetectRunaway } from "./r6-helpers.js";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";

it("claims, renews, and advances when the doorbell or a poll tick arrives", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", [
    "createOrchestrationHost",
  ]);
  const calls: string[] = [];
  const host = createOrchestrationHost({
    claim(lane: string) {
      calls.push(`claim:${lane}`);
      if (lane === "stop") return undefined;
      return { goalId: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV", kind: "start_worker", attempts: 1 };
    },
    renewLease(goalId: string) {
      calls.push(`renew:${goalId}`);
    },
    advanceGoal(goalId: string) {
      calls.push(`advance:${goalId}`);
    },
    execute(command: { goalId: string }) {
      calls.push(`execute:${command.goalId}`);
    },
    recover() {
      calls.push("recover");
    },
    listGoalsToAdvance() {
      return [{ goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FBV" }];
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
  });
  host.doorbell();
  expect(calls).toEqual([
    "claim:stop",
    "claim:normal",
    "execute:g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    "renew:g_01ARZ3NDEKTSV4RRFFQ69G5FBV",
    "advance:g_01ARZ3NDEKTSV4RRFFQ69G5FBV",
  ]);
  calls.length = 0;
  host.tick(0);
  expect(calls).toContain("claim:normal");
  expect(calls).toContain("renew:g_01ARZ3NDEKTSV4RRFFQ69G5FBV");
  expect(calls).toContain("advance:g_01ARZ3NDEKTSV4RRFFQ69G5FBV");
  calls.length = 0;
  host.closeClaims();
  host.doorbell();
  host.tick(1_000);
  expect(calls).toEqual([]);
});

it("claims the stop lane while the normal lane is full and reports a guard after a commit", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", [
    "createOrchestrationHost",
  ]);
  const calls: string[] = [];
  const host = createOrchestrationHost({
    maxWorkers: 2,
    runningCount(lane: string) {
      return lane === "normal" ? 4 : 0;
    },
    claim(lane: string) {
      calls.push(`claim:${lane}`);
      return undefined;
    },
    renewLease() {},
    advanceGoal(goalId: string) {
      calls.push(`advance:${goalId}`);
    },
    execute() {},
    recover() {},
    listGoalsToAdvance() {
      return [{ goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FBV" }];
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
    detectRunaway(reason: string) {
      calls.push(`guard:${reason}`);
      return undefined;
    },
  });
  host.doorbell();
  expect(calls).toEqual(["claim:stop", "advance:g_01ARZ3NDEKTSV4RRFFQ69G5FBV", "guard:commit"]);
});

it("settles an armed deadline only after the process is confirmed gone", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", [
    "createOrchestrationHost",
  ]);
  const calls: string[] = [];
  let fire: (() => void) | undefined;
  let gone = false;
  let claimed = false;
  const host = createOrchestrationHost({
    claim(lane: string) {
      calls.push(`claim:${lane}`);
      if (lane !== "normal" || claimed) return undefined;
      claimed = true;
      return { goalId: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV", kind: "start_worker", attempts: 1 };
    },
    execute(_command: { goalId: string }, ctx?: { signal: { aborted: boolean } }) {
      calls.push(ctx?.signal.aborted === false ? "execute:live" : "execute:dead");
    },
    recover() {
      calls.push("recover");
    },
    scheduleTimer(delayMs: number, callback: () => void) {
      calls.push(`arm:${delayMs}`);
      fire = callback;
      return () => {
        calls.push("cancel");
      };
    },
    confirmGone() {
      return gone;
    },
    onDeadline(_command: { goalId: string }, completion: { event: { reason?: string } | null }) {
      calls.push(`deadline:${completion.event?.reason ?? "none"}`);
    },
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
  });
  host.doorbell();
  expect(calls).toEqual(["claim:stop", "claim:normal", "arm:690000", "execute:live"]);
  fire?.();
  host.tick(0);
  expect(calls).not.toContain("deadline:timeout");
  gone = true;
  host.tick(0);
  expect(calls).toContain("deadline:timeout");
});

it("cancels an armed deadline when shutdown starts", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", [
    "createOrchestrationHost",
  ]);
  const calls: string[] = [];
  const host = createOrchestrationHost({
    claim(lane: string) {
      if (lane !== "normal") return undefined;
      return { goalId: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV", kind: "stop_worker", attempts: 1 };
    },
    execute() {},
    recover() {},
    scheduleTimer(_delayMs: number, _callback: () => void) {
      calls.push("arm");
      return () => {
        calls.push("cancel");
      };
    },
    confirmGone() {
      return false;
    },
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
    pause() {
      return Promise.resolve();
    },
    waitTransactions() {
      return Promise.resolve("done" as const);
    },
    releaseLeases() {
      calls.push("release");
    },
  });
  host.doorbell();
  const result = await host.shutdown();
  expect(calls).toEqual(["arm", "cancel", "release"]);
  expect(result.exitCode).toBe(0);
});

it("fails startup with exit 78 when an executor kind is missing", async () => {
  const { serveUntilSignal } = await importAllOrFail("src/orchestration/application/host.ts", ["serveUntilSignal"]);
  let listened = false;
  const code = await serveUntilSignal({
    nodeEnv: "test",
    registry: {
      kinds() {
        return ["start_worker"];
      },
      exampleConfig() {
        return {};
      },
      create() {
        return {};
      },
    },
    signals: {
      once() {
        listened = true;
      },
    },
  });
  expect(code).toBe(78);
  expect(listened).toBe(false);
});

it("stops the ticker when shutdown rejects and redacts a lease-release failure", async () => {
  const { serveUntilSignal } = await importAllOrFail("src/orchestration/application/host.ts", ["serveUntilSignal"]);
  const secret = "sk-synthetic-key-0123456789abcdef";
  let stopTicks = 0;
  let handled = false;
  let released = false;
  const logs: string[] = [];
  let first: (() => void) | undefined;
  const pending = serveUntilSignal({
    nodeEnv: "test",
    signals: {
      once(event: string, listener: () => void) {
        if (event === "SIGTERM") first = listener;
      },
    },
    host: {
      doorbell() {},
      tick() {},
      noteTool() {},
      closeClaims() {},
      shutdown() {
        return {
          then(_onOk: (value: { exitCode: number }) => void, onErr?: (error: unknown) => void) {
            handled = typeof onErr === "function";
            onErr?.(new Error(`shutdown ${secret} /tmp/work/goal`));
          },
        };
      },
    },
    schedule() {
      return () => {
        stopTicks += 1;
      };
    },
    releaseLeases() {
      released = true;
      return {
        then(_resolve: (value: unknown) => void, reject?: (error: unknown) => void) {
          reject?.(new Error(`lease ${secret} /tmp/work/goal`));
        },
      };
    },
    knownSecrets: [secret],
    log(line: string) {
      logs.push(line);
    },
  });
  first?.();
  await flushMicrotasks();
  const code = await Promise.race([
    pending,
    new Promise((resolve) => setTimeout(() => resolve("hung"), 50)),
  ]);
  expect(handled).toBe(true);
  expect(stopTicks).toBe(1);
  expect(released).toBe(true);
  expect(code).not.toBe("hung");
  expect(code).not.toBe(0);
  expect(logs.join("\n")).not.toContain(secret);
  expect(logs.join("\n")).not.toContain("/tmp/work");
});

it("multiplies the host tick and redacts a startup failure without rewriting exit 11", async () => {
  const { hostTickIntervalMs, publishStartupFailure, explicitExitCode, startHostTicker } = await importAllOrFail(
    "src/orchestration/application/host.ts",
    ["hostTickIntervalMs", "publishStartupFailure", "explicitExitCode", "startHostTicker"],
  );
  expect(hostTickIntervalMs("test", {})).toBe(100);
  expect(hostTickIntervalMs("test", { CIMEDIC_TEST_TIME_SCALE: "0.01" })).toBe(1);
  expect(hostTickIntervalMs("production", { CIMEDIC_TEST_TIME_SCALE: "0.01" })).toBe(100);
  const secret = "sk-synthetic-key-0123456789abcdef";
  const line = publishStartupFailure(new Error(`bad ${secret} /tmp/work/goal`), [secret]);
  expect(line).not.toContain(secret);
  expect(line).not.toContain("/tmp/work");
  expect(explicitExitCode(Object.assign(new Error("process exit"), { exitCode: 11 }))).toBe(11);
  expect(explicitExitCode(new Error("boom"))).toBeUndefined();

  const queued: Array<() => void> = [];
  const errors: string[] = [];
  let ticks = 0;
  const stop = startHostTicker({
    intervalMs: 100,
    setTimer(fn: () => void, ms: number) {
      expect(ms).toBe(100);
      queued.push(fn);
      return queued.length;
    },
    clearTimer() {},
    tick() {
      ticks += 1;
      if (ticks === 1) throw new Error(`boom ${secret} /tmp/work/goal`);
    },
    onError(text: string) {
      errors.push(text);
    },
    knownSecrets: [secret],
  });
  expect(queued).toHaveLength(1);
  queued[0]?.();
  expect(ticks).toBe(1);
  expect(queued.length).toBeGreaterThanOrEqual(2);
  expect(errors.join("\n")).not.toContain(secret);
  expect(errors.join("\n")).not.toContain("/tmp/work");
  stop();
});

it("settles a thrown config error as exit 78 and keeps an in-try process exit", async () => {
  const { settleStartupError } = await importAllOrFail(
    "src/orchestration/application/host.ts",
    ["settleStartupError"],
  );
  const secret = "sk-synthetic-key-0123456789abcdef";
  const configError = Object.assign(new Error("worker.real requires c6b"), { exitCode: 78, name: "ConfigError" });
  expect(settleStartupError(configError, [secret])).toEqual({
    action: "exit",
    code: 78,
    line: "worker.real requires c6b",
  });
  const marker = Object.assign(new Error("process exit"), { exitCode: 11 });
  expect(settleStartupError(marker, [secret])).toEqual({ action: "rethrow" });
  const leaked = settleStartupError(new Error(`bad ${secret} /tmp/work/goal`), [secret]);
  expect(leaked.action).toBe("exit");
  expect(leaked.code).toBe(78);
  expect(leaked.line).not.toContain(secret);
  expect(leaked.line).not.toContain("/tmp/work");
});

it("a child process exits 130 within 500ms when SIGINT arrives during the shutdown pause", async () => {
  const child = spawn(process.execPath, ["--experimental-strip-types", join("tests", "unit", "orchestration", "application", "second-signal-child.ts")], {
    cwd: process.cwd(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let signaledAt = 0;
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
    if (signaledAt === 0 && stdout.includes("ready\n")) {
      signaledAt = Date.now();
      child.kill("SIGINT");
    }
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const [code, signal] = (await once(child, "exit")) as [number | null, NodeJS.Signals | null];
  const detail = `signal=${String(signal)} stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`;
  expect(signaledAt, detail).toBeGreaterThan(0);
  expect(Date.now() - signaledAt, detail).toBeLessThan(500);
  expect(code, detail).toBe(130);
  expect(stdout, detail).toContain("ready\n");
}, 15_000);

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const GOAL_B = "g_01ARZ3NDEKTSV4RRFFQ69G5FBV";
const OUTBOX_A = "o_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OUTBOX_B = "o_01ARZ3NDEKTSV4RRFFQ69G5FBV";

function idleSchedulerPorts(): Record<string, unknown> {
  return {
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
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let pass = 0; pass < 12; pass += 1) {
    await Promise.resolve();
  }
}

it("cancels only the settled command deadline and settles that claim by outbox id", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", [
    "createOrchestrationHost",
  ]);
  const queued = [
    { goalId: GOAL_A, kind: "start_worker", attempts: 1, outbox_id: OUTBOX_A, claim_token: "tok-a" },
    { goalId: GOAL_B, kind: "start_worker", attempts: 1, outbox_id: OUTBOX_B, claim_token: "tok-b" },
  ];
  let cursor = 0;
  const timers: Array<{ fire: () => void; cancelled: boolean }> = [];
  const gone: string[] = [];
  const completed: string[] = [];
  const deadlines: string[] = [];
  let resolveSettled: (value: unknown) => void = () => {};
  const host = createOrchestrationHost({
    ...idleSchedulerPorts(),
    claim(lane: string) {
      if (lane !== "normal") return undefined;
      const next = queued[cursor];
      if (next === undefined) return undefined;
      cursor += 1;
      return next;
    },
    execute(command: { outbox_id?: string }) {
      if (command.outbox_id === OUTBOX_A) {
        return new Promise((resolve) => {
          resolveSettled = resolve;
        });
      }
      return new Promise(() => {});
    },
    recover() {},
    scheduleTimer(_delayMs: number, fire: () => void) {
      const row = { fire, cancelled: false };
      timers.push(row);
      return () => {
        row.cancelled = true;
      };
    },
    confirmGone(command?: { outbox_id?: string }) {
      gone.push(command?.outbox_id ?? "missing");
      return true;
    },
    completeCommand(outboxId: string, token: string, drafts: readonly { type?: string }[]) {
      completed.push(`${outboxId}:${token}:${drafts.map((draft) => draft.type ?? "").join(",")}`);
    },
    onDeadline(command: { outbox_id?: string }, completion: { event: { reason?: string } | null }) {
      deadlines.push(`${command.outbox_id ?? "missing"}:${completion.event?.reason ?? "none"}`);
    },
  });
  host.doorbell();
  host.doorbell();
  expect(timers).toHaveLength(2);
  resolveSettled({ ok: true, drafts: [{ type: "worker.started" }] });
  await flushMicrotasks();
  expect(timers[0]?.cancelled).toBe(true);
  expect(timers[1]?.cancelled).toBe(false);
  expect(completed).toEqual([`${OUTBOX_A}:tok-a:worker.started`]);
  expect(gone).toContain(OUTBOX_A);
  timers[0]?.fire();
  host.tick(0);
  expect(deadlines).toEqual([]);
  timers[1]?.fire();
  host.tick(0);
  expect(deadlines).toEqual([`${OUTBOX_B}:timeout`]);
  expect(gone).toContain(OUTBOX_B);
  expect(gone).not.toContain("missing");
});

it("fails a rejected execute with a scrubbed error and cancels that command deadline", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", [
    "createOrchestrationHost",
  ]);
  const timers: Array<{ cancelled: boolean }> = [];
  const failed: string[] = [];
  let claimed = false;
  const host = createOrchestrationHost({
    ...idleSchedulerPorts(),
    knownSecrets: ["sk-synthetic-key-0123456789abcdef"],
    claim(lane: string) {
      if (lane !== "normal" || claimed) return undefined;
      claimed = true;
      return { goalId: GOAL_A, kind: "start_worker", attempts: 1, outbox_id: OUTBOX_A, claim_token: "tok-fail" };
    },
    execute() {
      return Promise.reject(new Error("boom /tmp/work/goal sk-synthetic-key-0123456789abcdef"));
    },
    recover() {},
    scheduleTimer(_delayMs: number, _fire: () => void) {
      const row = { cancelled: false };
      timers.push(row);
      return () => {
        row.cancelled = true;
      };
    },
    confirmGone(command?: { outbox_id?: string }) {
      return command?.outbox_id === OUTBOX_A;
    },
    failCommand(outboxId: string, token: string, failure: unknown) {
      failed.push(`${outboxId}:${token}:${JSON.stringify(failure)}`);
    },
    completeCommand() {
      failed.push("completed");
    },
  });
  host.doorbell();
  await flushMicrotasks();
  expect(failed).toHaveLength(1);
  expect(failed[0]).toContain(`${OUTBOX_A}:tok-fail:`);
  expect(failed[0]).not.toContain("/tmp/work/goal");
  expect(failed[0]).not.toContain("sk-synthetic-key-0123456789abcdef");
  expect(timers[0]?.cancelled).toBe(true);
});

it("persists a synchronous execute throw without the secret", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", [
    "createOrchestrationHost",
  ]);
  const secret = "sk-synthetic-key-0123456789abcdef";
  const failed: string[] = [];
  const stderr: string[] = [];
  let claimed = false;
  const host = createOrchestrationHost({
    ...idleSchedulerPorts(),
    knownSecrets: [secret],
    claim(lane: string) {
      if (lane !== "normal" || claimed) return undefined;
      claimed = true;
      return { goalId: GOAL_A, kind: "start_worker", attempts: 1, outbox_id: OUTBOX_A, claim_token: "tok-sync" };
    },
    execute() {
      throw new Error(`boom /tmp/work/goal ${secret}`);
    },
    recover() {},
    confirmGone(command?: { outbox_id?: string }) {
      return command?.outbox_id === OUTBOX_A;
    },
    failCommand(outboxId: string, token: string, failure: unknown) {
      failed.push(`${outboxId}:${token}:${JSON.stringify(failure)}`);
    },
    onExecutorError(line: string) {
      stderr.push(line);
    },
  });
  expect(() => host.doorbell()).not.toThrow();
  await flushMicrotasks();
  expect(failed).toHaveLength(1);
  expect(failed[0]).toContain(`${OUTBOX_A}:tok-sync:`);
  expect(failed[0]).not.toContain(secret);
  expect(failed[0]).not.toContain("/tmp/work/goal");
  expect(stderr.join("\n")).not.toContain(secret);
  expect(stderr.join("\n")).not.toContain("/tmp/work/goal");
});

it("scales a hard deadline and wakes executors on the scaled 250ms interval", async () => {
  const { createOrchestrationHost, wireOrchestrationHost } = await importAllOrFail(
    "src/orchestration/application/host.ts",
    ["createOrchestrationHost", "wireOrchestrationHost"],
  );
  const calls: string[] = [];
  const host = createOrchestrationHost({
    ...idleSchedulerPorts(),
    timeScale: 0.01,
    executorWake() {
      calls.push("wake");
    },
    claim(lane: string) {
      if (lane !== "normal") return undefined;
      calls.push("claim");
      return { goalId: GOAL_A, kind: "start_worker", attempts: 1, outbox_id: OUTBOX_A, claim_token: "tok-scale" };
    },
    execute() {
      calls.push("execute");
    },
    scheduleTimer(delayMs: number) {
      calls.push(`arm:${delayMs}`);
      return () => undefined;
    },
    confirmGone() {
      return false;
    },
  });
  host.tick(0);
  expect(calls).toContain("arm:6900");
  expect(calls).toContain("wake");
  const wakes = () => calls.filter((call) => call === "wake").length;
  const afterFirst = wakes();
  host.tick(2);
  expect(wakes()).toBe(afterFirst);
  host.tick(3);
  expect(wakes()).toBe(afterFirst + 1);

  const woken: string[] = [];
  const wired = wireOrchestrationHost({
    store: {
      claimCommands() {
        return [];
      },
      completeCommand() {},
      failCommand() {},
      withGoalTx() {},
      withEmergencyTx() {},
      subscribe() {
        return () => undefined;
      },
      recordHeartbeat() {},
    },
    executors: {
      get(kind: string) {
        return {
          kind,
          hard_deadline_ms: 690_000,
          execute() {},
          recover() {},
          cleanup() {
            return { confirmed_gone: true };
          },
          onWake() {
            woken.push(kind);
          },
        };
      },
    },
    faults: {
      hit() {},
      async pause() {},
    },
    machine: {
      rehydrate() {},
      step() {},
      emergencyStop() {},
    },
    policy: { check() {} },
    runtime: { async runTurn() { return {}; } },
    contextBuilder: { build() { return {}; } },
    timeScale: 0.01,
  });
  wired.tick(0);
  expect(woken).toContain("start_worker");
  const armed = woken.length;
  wired.tick(2);
  expect(woken).toHaveLength(armed);
  wired.tick(3);
  expect(woken.length).toBeGreaterThan(armed);
});

it("settles a recovery rejection through failCommand for that claim", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", [
    "createOrchestrationHost",
  ]);
  const failed: string[] = [];
  let claimed = false;
  const host = createOrchestrationHost({
    ...idleSchedulerPorts(),
    claim(lane: string) {
      if (lane !== "normal" || claimed) return undefined;
      claimed = true;
      return { goalId: GOAL_A, kind: "run_review", attempts: 2, outbox_id: OUTBOX_A, claim_token: "tok-recover" };
    },
    execute() {
      failed.push("execute");
      return Promise.resolve({ ok: true, drafts: [] });
    },
    recover() {
      return Promise.reject(new Error("recover failed"));
    },
    scheduleTimer(_delayMs: number, _fire: () => void) {
      return () => {};
    },
    confirmGone(command?: { outbox_id?: string }) {
      return command?.outbox_id === OUTBOX_A;
    },
    failCommand(outboxId: string, token: string) {
      failed.push(`fail:${outboxId}:${token}`);
    },
    completeCommand() {
      failed.push("completed");
    },
  });
  host.doorbell();
  await flushMicrotasks();
  expect(failed).toEqual([`fail:${OUTBOX_A}:tok-recover`]);
});

it("keeps the Faults instance from boot instead of discarding it", async () => {
  const { bootHost, createBootRegistry } = await importAllOrFail("src/orchestration/application/host.ts", [
    "bootHost",
    "createBootRegistry",
  ]);
  const { fakeExecutorFactoryEntries } = await import("./r6-helpers.js");
  const built = createBootRegistry(fakeExecutorFactoryEntries(), { implementation: "fake" });
  expect(built.ok).toBe(true);
  if (!built.ok) return;
  const booted = bootHost({ nodeEnv: "test" }, built.registry, "none");
  expect(booted.ok).toBe(true);
  expect(typeof booted.faults?.hit).toBe("function");
  expect(typeof booted.faults?.pause).toBe("function");
});

it("runs claim, execute, settlement, doorbell wake, and heartbeat through wireOrchestrationHost", async () => {
  const { wireOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", [
    "wireOrchestrationHost",
  ]);
  const calls: string[] = [];
  const hits: string[] = [];
  let notify: (() => void) | undefined;
  let claimed = false;
  const host = wireOrchestrationHost({
    store: {
      claimCommands(input: { kinds: string[] }) {
        calls.push(`claim:${input.kinds.join("+")}`);
        if (!input.kinds.includes("start_worker") || claimed) return [];
        claimed = true;
        return [{
          goalId: GOAL_A,
          kind: "start_worker" as const,
          attempts: 1,
          outbox_id: OUTBOX_A,
          claim_token: "tok-wire",
        }];
      },
      completeCommand(outboxId: string, token: string, drafts: readonly { type?: string }[]) {
        calls.push(`complete:${outboxId}:${token}:${drafts.map((draft) => draft.type ?? "").join(",")}`);
      },
      failCommand() {
        calls.push("fail");
      },
      withGoalTx(_goalId: string, _lease: unknown, run: (tx: unknown) => unknown) {
        return run({});
      },
      withEmergencyTx(_goalId: string, run: (tx: unknown) => unknown) {
        return run({});
      },
      subscribe(_channel: string, listener: () => void) {
        notify = listener;
        return () => undefined;
      },
      recordHeartbeat() {
        calls.push("heartbeat");
      },
    },
    executors: {
      get(kind: string) {
        return {
          kind,
          hard_deadline_ms: 690_000,
          execute(command: { outbox_id?: string }) {
            calls.push(`execute:${command.outbox_id ?? "missing"}`);
            return Promise.resolve({ ok: true, drafts: [{ type: "worker.started" }] });
          },
          recover() {
            return Promise.resolve({ ok: true, drafts: [] });
          },
          cleanup(command: { outbox_id?: string }) {
            calls.push(`cleanup:${command.outbox_id ?? "missing"}`);
            return Promise.resolve({ confirmed_gone: true });
          },
        };
      },
    },
    faults: {
      hit(point: string) {
        hits.push(point);
      },
      async pause() {},
    },
    machine: {
      rehydrate() {
        return {};
      },
      step() {
        return { state: {}, effects: [] };
      },
      emergencyStop() {
        return [];
      },
    },
    policy: {
      check() {
        return { allowed: true };
      },
    },
    runtime: {
      runTurn() {
        return Promise.resolve(undefined);
      },
    },
    contextBuilder: {
      build() {
        return { prompt_version: "p3", system: "s", user: "u" };
      },
    },
    scheduleTimer(delayMs: number, _fire: () => void) {
      calls.push(`arm:${delayMs}`);
      return () => {
        calls.push("cancel");
      };
    },
    confirmGone(command: { outbox_id?: string }) {
      calls.push(`gone:${command?.outbox_id ?? "missing"}`);
      return true;
    },
    listGoalsToAdvance() {
      return [];
    },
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
    renewLease() {},
    advanceGoal() {},
  });
  expect(typeof notify).toBe("function");
  notify?.();
  await flushMicrotasks();
  expect(hits).toContain("disp.after_claim");
  expect(calls).toContain(`execute:${OUTBOX_A}`);
  expect(calls).toContain(`gone:${OUTBOX_A}`);
  expect(calls).toContain(`cleanup:${OUTBOX_A}`);
  expect(calls).toContain(`complete:${OUTBOX_A}:tok-wire:worker.started`);
  expect(calls).toContain("cancel");
  host.tick(10_000);
  expect(calls).toContain("heartbeat");
});

it("wires the frozen factory through doorbell, lease advance, runTurn, lease-bounded claim, and kill takeover", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", [
    "wireLiveHost",
  ]);
  const trace: string[] = [];
  let zeroArgProbes = 0;
  const store = {
    start() {
      trace.push("start");
    },
    dispose() {
      trace.push("dispose");
    },
    claimCommands(input: { kinds: string[]; lease_ms: number }) {
      trace.push(`claim:${input.kinds.join("+")}:${input.lease_ms}`);
      if (!input.kinds.includes("stop_worker")) return [];
      return [{
        goalId: GOAL_A,
        kind: "stop_worker" as const,
        attempts: 1,
        outbox_id: OUTBOX_A,
        claim_token: "tok-live",
      }];
    },
    completeCommand() {
      trace.push("complete");
    },
    failCommand() {
      trace.push("fail");
    },
    noteDelivery() {
      return { count: 1 };
    },
    withGoalTx(_goalId: string, _lease: unknown, run: (tx: {
      append(): { id: string; goal_seq: number };
      writeCursor(): void;
      writeProjection(): void;
      getCursor(): number;
    }) => void) {
      let seq = 1;
      return run({
        getCursor() {
          return 0;
        },
        append() {
          seq += 1;
          return { id: "e_01ARZ3NDEKTSV4RRFFQ69G5FBV", goal_seq: seq };
        },
        writeCursor() {},
        writeProjection() {},
      });
    },
    withEmergencyTx(_goalId: string, run: (tx: unknown) => unknown) {
      return run({});
    },
    subscribe() {
      return () => undefined;
    },
    recordHeartbeat() {
      trace.push("heartbeat");
    },
    acquireLease(goalId: string) {
      trace.push(`acquire:${goalId}`);
      return { epoch: 3 };
    },
    listGoalsToAdvance() {
      return [{ goal_id: GOAL_B }];
    },
    renewLease(goalId: string) {
      trace.push(`renew:${goalId}`);
      return true;
    },
    readEvents(goalId: string) {
      trace.push(`events:${goalId}`);
      return [{ goal_seq: 1, type: "goal.received" }];
    },
    listKillPending() {
      return [{ goal_id: GOAL_A, kill_id: "kill-live" }];
    },
    tryLock() {
      return false;
    },
    takeOverForKill(goalId: string) {
      trace.push(`take:${goalId}`);
    },
    advance(goalId: string) {
      trace.push(`kill-advance:${goalId}`);
    },
    listIncompleteKills() {
      return [{ kill_id: "kill-left", registered_at: "1970-01-01T00:00:00.000Z" }];
    },
    resumeKill(killId: string) {
      trace.push(`resume:${killId}`);
    },
  };
  const factory = Object.assign(
    () => {
      throw new Error("zero-arg factory");
    },
    {
      create(kind: string, config: { max_workers?: number }) {
        trace.push(`create:${kind}:${config.max_workers ?? 0}`);
        return store;
      },
    },
  );
  const domain = {
    EventStoreFactory: factory,
    Goal: {
      // Frozen C3 signature: `Goal.rehydrate(events, deps)` with `deps = { hash(utf8) → 64hex }`.
      rehydrate(events: unknown[], deps: { hash(utf8: string): string }) {
        if (events === undefined) {
          zeroArgProbes += 1;
          throw new Error("NotImplemented: Goal.rehydrate");
        }
        trace.push(`rehydrate:${Array.isArray(events) ? events.length : -1}:${typeof deps?.hash}`);
        return {
          goal_id: GOAL_B,
          kill_requested: false,
          terminal: false,
          needs_turn: true,
          narrow_tools: false,
          phase: "dispatch",
          attempt: 1,
          awaiting_seq: 1,
          max_tokens: 80_000,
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
    step(state: unknown, _event: unknown, deps: { hash(utf8: string): string }) {
      if (state === undefined) {
        zeroArgProbes += 1;
        throw new Error("NotImplemented: step");
      }
      trace.push(`step:${typeof deps?.hash}`);
      return { state, effects: [], terminal: false };
    },
    projection(state: unknown) {
      return state;
    },
    detectRunaway: formalDetectRunaway,
    allowedTools: formalAllowedTools,
    emergencyStop(facts: unknown, reason: string, summary: string) {
      trace.push(`emergency:${reason}:${summary}:${facts === undefined ? "missing" : "facts"}`);
      return [];
    },
    check(state: unknown, decision: unknown, cfg: unknown) {
      trace.push(`policy:${state === undefined}:${decision === undefined}:${cfg === undefined}`);
      return { allow: true };
    },
    AgentRuntime: {
      runTurn(input: { goal_id?: string }) {
        trace.push(`runTurn:${input.goal_id ?? "missing"}`);
        return Promise.resolve({
          kind: "decision",
          name: "finish",
          decision: { tool: "finish", args: { outcome: "fixed", summary: "done", evidence: [] } },
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      },
    },
    ContextBuilder: {
      build(input: { goal_id?: string }) {
        trace.push(`build:${input?.goal_id ?? "missing"}`);
        return { prompt_version: "p3", system: "s", user: "u" };
      },
    },
  };
  const registry = {
    create(kind: string) {
      return {
        port: {
          kind,
          hard_deadline_ms: 15_000,
          execute(command: { outbox_id?: string }) {
            trace.push(`execute:${command.outbox_id ?? "missing"}`);
            return Promise.resolve({ ok: true, drafts: [{ type: "worker.exited" }] });
          },
          recover() {
            return Promise.resolve({ kind: "done", drafts: [] });
          },
          cleanup() {
            return Promise.resolve({ confirmed_gone: true });
          },
        },
        dispose() {},
      };
    },
  };
  const wired = wireLiveHost({
    domain,
    registry,
    faults: { hit() {}, async pause() {} },
    holder: "host-1",
    maxWorkers: 2,
    storeKind: "fake",
    storeConfig: { max_workers: 2 },
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  expect(zeroArgProbes).toBe(0);
  expect(trace).toContain("create:fake:2");
  expect(trace).toContain("start");
  wired.host.doorbell();
  await flushMicrotasks();
  await wired.host.tick(1_001);
  await flushMicrotasks();
  expect(zeroArgProbes).toBe(0);
  expect(trace).toContain(`renew:${GOAL_B}`);
  expect(trace).toContain(`acquire:${GOAL_B}`);
  // C4-SCH-02: the state is `Goal.rehydrate(events[1..cursor])` (nothing at cursor 0), then every
  // event after the cursor is stepped once; C3 receives `Deps = { hash }` each time.
  expect(trace).toContain(`rehydrate:0:function`);
  expect(trace).toContain("step:function");
  expect(trace).toContain(`build:${GOAL_B}`);
  expect(trace).toContain(`runTurn:${GOAL_B}`);
  expect(trace).toContain("claim:stop_worker:45000");
  expect(trace).toContain("claim:start_worker:720000");
  expect(trace).toContain("claim:run_review:390000");
  expect(trace.some((line) => line.startsWith("claim:normal:"))).toBe(false);
  expect(trace).toContain(`execute:${OUTBOX_A}`);
  expect(trace).toContain("complete");
  expect(trace).toContain(`take:${GOAL_A}`);
  expect(trace).toContain("resume:kill-left");
  wired.host.closeClaims();
});

it("keeps kill takeover when the dispatcher claim throws in the same tick", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", [
    "createOrchestrationHost",
  ]);
  const seen: string[] = [];
  const host = createOrchestrationHost({
    claim() {
      throw new Error("claim exploded");
    },
    renewLease() {},
    advanceGoal() {},
    execute() {},
    recover() {},
    listGoalsToAdvance() {
      return [];
    },
    writeHeartbeat() {},
    listKillPending() {
      return [{ goal_id: GOAL_A, kill_id: "kill-a" }];
    },
    tryLock() {
      return false;
    },
    takeOverForKill(goalId: string) {
      seen.push(`take:${goalId}`);
    },
    advance() {},
    listIncompleteKills() {
      return [];
    },
    resumeKill() {},
  });
  expect(() => host.tick(0)).not.toThrow();
  await Promise.resolve();
  await Promise.resolve();
  expect(seen).toEqual([`take:${GOAL_A}`]);
});
