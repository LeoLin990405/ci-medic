// D1 unit tests for CommandExecutorRegistry, FaultsFactory, and GoalScopeFactory.
// Acceptance tests stay in tests/acceptance and are not touched here.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../../helpers/importOrFail.js";

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    const err = error as { code?: string; message?: string };
    return `${err.code ?? ""} ${err.message ?? ""}`;
  }
  return "(no error)";
}

it("registry rejects an unexpected executor kind push", async () => {
  const createCommandExecutorRegistry = await importOrFail(
    "src/orchestration/application/factories/index.ts",
    "createCommandExecutorRegistry",
  );
  const registry = createCommandExecutorRegistry();
  const error = codeOf(() =>
    registry.register("push", { validate: () => [], create: () => ({ port: {} }) }),
  );
  expect(error).toContain("factory_unknown_kind");
  expect(error).toContain("unexpected executor kind push");
});

it("boot fails when run_review is not registered", async () => {
  const createCommandExecutorRegistry = await importOrFail(
    "src/orchestration/application/factories/index.ts",
    "createCommandExecutorRegistry",
  );
  const bootFactories = await importOrFail(
    "src/orchestration/application/factories/index.ts",
    "bootFactories",
  );
  const registry = createCommandExecutorRegistry();
  const registration = {
    validate: () => [],
    create: () => ({ port: { kind: "start_worker", hard_deadline_ms: 690_000 } }),
    exampleConfig: () => ({}),
  };
  registry.register("start_worker", registration);
  registry.register("stop_worker", registration);
  const result = bootFactories({ nodeEnv: "test" }, registry, "none");
  expect(result.exitCode).toBe(78);
  expect(result.ready).toBe(false);
  expect(result.stderr).toContain("missing executor run_review");
});

it("duplicate start_worker registration fails start-up", async () => {
  const createCommandExecutorRegistry = await importOrFail(
    "src/orchestration/application/factories/index.ts",
    "createCommandExecutorRegistry",
  );
  const assembleExecutors = await importOrFail(
    "src/orchestration/application/factories/index.ts",
    "assembleExecutors",
  );
  const registry = createCommandExecutorRegistry();
  const registration = { validate: () => [], create: () => ({ port: { kind: "start_worker" } }) };
  const result = assembleExecutors(registry, [
    { kind: "start_worker", registration },
    { kind: "start_worker", registration },
  ]);
  expect(result.exitCode).toBe(78);
  expect(result.ready).toBe(false);
  expect(result.stderr).toContain("factory_duplicate_kind");
});

it("a fake executor outside test fails start-up", async () => {
  const createCommandExecutorRegistry = await importOrFail(
    "src/orchestration/application/factories/index.ts",
    "createCommandExecutorRegistry",
  );
  const bootFactories = await importOrFail(
    "src/orchestration/application/factories/index.ts",
    "bootFactories",
  );
  const registry = createCommandExecutorRegistry();
  const result = bootFactories(
    { nodeEnv: "production", executorImplementation: "fake" },
    registry,
    "none",
  );
  expect(result.exitCode).toBe(78);
  expect(result.ready).toBe(false);
  expect(result.stderr).toContain("factory_fake_in_production");

  vi.stubEnv("NODE_ENV", "production");
  try {
    expect(codeOf(() => registry.create("fake", {}))).toContain("factory_fake_in_production");
  } finally {
    vi.unstubAllEnvs();
  }
});

it("test fault and pause settings outside test fail start-up", async () => {
  const createCommandExecutorRegistry = await importOrFail(
    "src/orchestration/application/factories/index.ts",
    "createCommandExecutorRegistry",
  );
  const bootFactories = await importOrFail(
    "src/orchestration/application/factories/index.ts",
    "bootFactories",
  );
  const registry = createCommandExecutorRegistry();
  const registration = { validate: () => [], create: () => ({ port: { kind: "start_worker" } }), exampleConfig: () => ({}) };
  registry.register("start_worker", registration);
  registry.register("stop_worker", registration);
  registry.register("run_review", registration);
  for (const env of [
    { nodeEnv: "production", testFault: "sched.before_tx_commit" },
    { nodeEnv: "production", testPauseDir: "/tmp/c4-pauses" },
  ]) {
    const result = bootFactories(env, registry, "none");
    expect(result.exitCode).toBe(78);
    expect(result.ready).toBe(false);
    expect(result.stderr).toContain("test hooks are only allowed when NODE_ENV=test");
  }
});

it("FaultsFactory refuses env outside test and none does nothing", async () => {
  const createFaultsFactory = await importOrFail(
    "src/orchestration/application/factories/index.ts",
    "createFaultsFactory",
  );
  const prod = createFaultsFactory({ nodeEnv: "production" });
  expect(prod.kinds().slice().sort()).toEqual(["env", "none"]);
  expect(codeOf(() => prod.create("env", { fault: "sched.before_tx_commit" }))).toContain(
    "test hooks are only allowed when NODE_ENV=test",
  );
  const none = prod.create("none", {}).port;
  const kill = vi.spyOn(process, "kill").mockImplementation(() => true as unknown as boolean);
  try {
    none.hit("sched.before_tx_commit");
    await none.pause("shutdown.waiting_tx");
    expect(kill).not.toHaveBeenCalled();
  } finally {
    kill.mockRestore();
  }
});

it("env hit SIGKILLs its own process on the n-th pass after logging", async () => {
  const createFaultsFactory = await importOrFail(
    "src/orchestration/application/factories/index.ts",
    "createFaultsFactory",
  );
  const killPoints = await importOrFail("src/orchestration/ports/faults.ts", "KILL_POINTS");
  expect([...killPoints]).toEqual([
    "sched.before_tx_commit",
    "sched.after_tx_commit",
    "turn.after_started",
    "turn.mid_tools",
    "turn.before_decision_commit",
    "disp.after_claim",
    "disp.after_begin_spawn",
    "disp.after_os_spawn",
    "disp.after_spawn",
    "disp.before_complete",
  ]);
  const factory = createFaultsFactory({ nodeEnv: "test" });
  const lines: string[] = [];
  const order: string[] = [];
  const faults = factory.create("env", {
    fault: "turn.mid_tools:3",
    log: (line: string) => {
      order.push(`log:${line}`);
      lines.push(line);
    },
  }).port;
  const kill = vi.spyOn(process, "kill").mockImplementation(() => {
    order.push("kill");
    return true;
  });
  try {
    faults.hit("sched.before_tx_commit");
    faults.hit("turn.mid_tools");
    faults.hit("turn.mid_tools");
    expect(kill).not.toHaveBeenCalled();
    faults.hit("turn.mid_tools");
    expect(lines).toEqual(["fault.hit turn.mid_tools"]);
    expect(order).toEqual(["log:fault.hit turn.mid_tools", "kill"]);
    expect(kill).toHaveBeenCalledWith(process.pid, "SIGKILL");
  } finally {
    kill.mockRestore();
  }
});

it("env pause blocks until release and otherwise warns after 60s", async () => {
  const pausePoints = await importOrFail("src/orchestration/ports/faults.ts", "PAUSE_POINTS");
  expect([...pausePoints]).toEqual([
    "turn.after_context_build",
    "turn.inprocess_poll",
    "disp.after_claim",
    "disp.before_begin_spawn",
    "disp.after_begin_spawn",
    "disp.after_os_spawn",
    "disp.between_recheck_and_release",
    "disp.after_spawn",
    "shutdown.waiting_tx",
  ]);
  const createFaultsFactory = await importOrFail(
    "src/orchestration/application/factories/index.ts",
    "createFaultsFactory",
  );
  const dir = mkdtempSync(join(tmpdir(), "c4-pause-"));
  const warns: string[] = [];
  const faults = createFaultsFactory({ nodeEnv: "test" }).create("env", {
    pauseDir: dir,
    warn: (line: string) => warns.push(line),
  }).port;
  try {
    await faults.pause("sched.before_tx_commit");
    expect(existsSync(join(dir, "sched.before_tx_commit.waiting"))).toBe(false);

    const point = "disp.after_os_spawn";
    const pending = faults.pause(point);
    const waiting = join(dir, `${point}.waiting`);
    const started = Date.now();
    while (!existsSync(waiting)) {
      if (Date.now() - started > 1_000) throw new Error("waiting file missing");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    writeFileSync(join(dir, `${point}.release`), "");
    await pending;
    expect(warns).toEqual([]);

    vi.useFakeTimers();
    const timed = faults.pause("shutdown.waiting_tx");
    await vi.advanceTimersByTimeAsync(60_000);
    await timed;
    expect(warns).toEqual(["pause.timeout shutdown.waiting_tx"]);

    const secret = join(dir, "secret.txt");
    writeFileSync(secret, "keep");
    const waitingLink = join(dir, "disp.after_claim.waiting");
    symlinkSync(secret, waitingLink);
    await expect(faults.pause("disp.after_claim")).rejects.toMatchObject({ code: "ELOOP" });
    expect(readFileSync(secret, "utf8")).toBe("keep");
    expect(lstatSync(waitingLink).isSymbolicLink()).toBe(true);

    const releaseLink = join(dir, "turn.after_context_build.release");
    symlinkSync(secret, releaseLink);
    vi.useFakeTimers();
    const linkedRelease = faults.pause("turn.after_context_build");
    await vi.advanceTimersByTimeAsync(60_000);
    await linkedRelease;
    expect(warns).toEqual([
      "pause.timeout shutdown.waiting_tx",
      "pause.timeout turn.after_context_build",
    ]);
    expect(readFileSync(secret, "utf8")).toBe("keep");
  } finally {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

it("a FIFO release file times out instead of blocking the event loop", async () => {
  const createFaultsFactory = await importOrFail(
    "src/orchestration/application/factories/index.ts",
    "createFaultsFactory",
  );
  const dir = mkdtempSync(join(tmpdir(), "c4-fifo-"));
  const warns: string[] = [];
  const faults = createFaultsFactory({ nodeEnv: "test" }).create("env", {
    pauseDir: dir,
    warn: (line: string) => warns.push(line),
  }).port;
  const point = "disp.after_spawn";
  const release = join(dir, `${point}.release`);
  const made = spawnSync("mkfifo", [release]);
  expect(made.status, made.stderr.toString()).toBe(0);
  try {
    vi.useFakeTimers();
    const pending = faults.pause(point);
    await vi.advanceTimersByTimeAsync(60_000);
    await pending;
    expect(warns).toEqual([`pause.timeout ${point}`]);
    expect(lstatSync(release).isFIFO()).toBe(true);
  } finally {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

it("rejects a pause dir reached through a symlink ancestor", async () => {
  const createFaultsFactory = await importOrFail(
    "src/orchestration/application/factories/index.ts",
    "createFaultsFactory",
  );
  const root = mkdtempSync(join(tmpdir(), "c4-ancestor-"));
  const target = mkdtempSync(join(root, "target-"));
  const parent = mkdtempSync(join(root, "parent-"));
  const link = join(parent, "mid");
  symlinkSync(target, link);
  const child = join(link, "child");
  mkdirSync(child);
  const point = "disp.after_claim";
  const faults = createFaultsFactory({ nodeEnv: "test" }).create("env", { pauseDir: child }).port;
  vi.useFakeTimers();
  try {
    const pending = faults.pause(point);
    const outcome = await Promise.race([
      pending.then(() => "ok", (error: { code?: string }) => error.code ?? "error"),
      vi.advanceTimersByTimeAsync(50).then(() => "hung"),
    ]);
    expect(outcome).toBe("ELOOP");
    expect(existsSync(join(target, "child", `${point}.waiting`))).toBe(false);
  } finally {
    vi.clearAllTimers();
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  }
});

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const GOAL_B = "g_01ARZ3NDEKTSV4RRFFQ69G5FBV";

it("GoalScopeFactory releases resources by type only after a confirmed terminal", async () => {
  const createGoalScopeFactory = await importOrFail(
    "src/orchestration/application/factories/index.ts",
    "createGoalScopeFactory",
  );
  expect(codeOf(() => createGoalScopeFactory().create("secret-value"))).toContain("factory_invalid_config");
  expect(codeOf(() => createGoalScopeFactory().create("secret-value"))).not.toContain("secret-value");

  const logs: string[] = [];
  const factory = createGoalScopeFactory({
    log: (message: string, fields: { goal_id: string }) => logs.push(`${message} ${fields.goal_id}`),
  });
  const scope = factory.create(GOAL_A);
  expect(factory.create(GOAL_A)).toBe(scope);

  const calls: string[] = [];
  scope.register({ type: "launcher", id: "a", end: () => calls.push("end-launcher") });
  scope.register({ type: "process", id: "p", end: () => calls.push("end-process") });
  scope.register({ type: "review_scratch", id: "s", remove: () => calls.push("rm-scratch") });
  scope.register({ type: "worker_workspace", id: "w", remove: () => calls.push("rm-workspace") });

  expect(scope.dispose({ terminal: null, commands: [] }).disposed).toBe(false);
  expect(scope.dispose({
    terminal: "stopped",
    commands: [{ status: "dead", error_code: "worker_unconfirmed", confirmed_gone: false }],
  }).disposed).toBe(false);
  expect(scope.dispose({
    terminal: "stopped",
    commands: [{ status: "dead", error_code: "claims_exhausted", confirmed_gone: false }],
  }).disposed).toBe(false);
  expect(calls).toEqual([]);
  expect(logs).toEqual([]);

  const stopped = factory.create(GOAL_B);
  const kept: string[] = [];
  stopped.register({ type: "process", id: "p", end: () => kept.push("end-process") });
  stopped.register({ type: "review_scratch", id: "s", remove: () => kept.push("rm-scratch") });
  stopped.register({ type: "worker_workspace", id: "w", remove: () => kept.push("rm-workspace") });
  expect(stopped.dispose({
    terminal: "stopped",
    commands: [{ status: "done" }, { status: "dead", error_code: "claims_exhausted", confirmed_gone: true }],
  }).disposed).toBe(true);
  expect(kept).toEqual(["end-process", "rm-scratch"]);
  expect(logs).toEqual([`scope.disposed ${GOAL_B}`]);
  stopped.dispose({ terminal: "stopped", commands: [{ status: "done" }] });
  expect(logs).toEqual([`scope.disposed ${GOAL_B}`]);
  expect(kept).toEqual(["end-process", "rm-scratch"]);

  expect(scope.dispose({ terminal: "finished", commands: [{ status: "done" }] }).disposed).toBe(true);
  expect(calls).toEqual(["end-launcher", "end-process", "rm-scratch", "rm-workspace"]);
  expect(logs).toEqual([`scope.disposed ${GOAL_B}`, `scope.disposed ${GOAL_A}`]);
});

it("GoalScopeFactory waits for executor disposers and retains workspace on stop", async () => {
  const createGoalScopeFactory = await importOrFail(
    "src/orchestration/application/factories/index.ts",
    "createGoalScopeFactory",
  );
  const calls: string[] = [];
  const scope = createGoalScopeFactory({ log: (message: string) => calls.push(message) }).create(GOAL_A);
  const stopped = { terminal: "stopped", commands: [{ status: "done" }] } as const;
  const unconfirmed = { terminal: "stopped", commands: [{ status: "dead", error_code: "worker_unconfirmed" }] } as const;
  scope.register({ dispose: async (options?: { retainWorkspace?: boolean }) => {
    expect(options?.retainWorkspace).toBe(true);
    calls.push("executor disposed");
    if (calls.length === 1) throw new Error("temporary cleanup failure");
  } });
  expect(scope.disposeExecutorResources(unconfirmed)).toBeUndefined();
  expect(scope.dispose(stopped).disposed).toBe(false);
  const cleanup = scope.disposeExecutorResources(stopped);
  expect(scope.disposeExecutorResources(stopped)).toBe(cleanup);
  await expect(cleanup).rejects.toThrow("temporary cleanup failure");
  expect(scope.dispose(stopped).disposed).toBe(false);
  await scope.disposeExecutorResources(stopped);
  expect(scope.dispose(stopped).disposed).toBe(true);
  expect(calls).toEqual(["executor disposed", "executor disposed", "scope.disposed"]);
});

it("C1 factory contract template holds for the three C4 factories", async () => {
  const createCommandExecutorRegistry = await importOrFail(
    "src/orchestration/application/factories/index.ts",
    "createCommandExecutorRegistry",
  );
  const createFaultsFactory = await importOrFail(
    "src/orchestration/application/factories/index.ts",
    "createFaultsFactory",
  );
  const createGoalScopeFactory = await importOrFail(
    "src/orchestration/application/factories/index.ts",
    "createGoalScopeFactory",
  );
  const bootFactories = await importOrFail(
    "src/orchestration/application/factories/index.ts",
    "bootFactories",
  );

  const registry = createCommandExecutorRegistry();
  let open = 0;
  const registration = {
    validate: (config: { name?: unknown }) => (typeof config?.name === "string" ? [] : [{ path: "/name" }]),
    create: () => {
      open += 1;
      let live = true;
      return {
        port: {
          kind: "start_worker",
          hard_deadline_ms: 690_000,
          async execute() {},
          async recover() {},
          async cleanup() { return { confirmed_gone: true }; },
        },
        dispose: () => {
          if (live) {
            live = false;
            open -= 1;
          }
        },
      };
    },
    exampleConfig: () => ({ name: "worker" }),
  };
  registry.register("start_worker", registration);
  registry.register("stop_worker", registration);
  registry.register("run_review", registration);
  const created = registry.create("start_worker", registry.exampleConfig("start_worker"));
  expect(created.port.kind).toBe("start_worker");
  expect(open).toBe(1);
  await created.dispose();
  await created.dispose();
  expect(open).toBe(0);
  const invalid = codeOf(() => registry.create("start_worker", { name: "secret-value", extra: true }));
  expect(invalid).not.toContain("secret-value");
  expect(codeOf(() => registry.create("start_worker", {}))).toContain("factory_invalid_config");
  expect(codeOf(() => registry.create("start_worker", {}))).toContain("/name");
  expect(codeOf(() => registry.create("nope", {}))).toContain("factory_unknown_kind");

  const refused = bootFactories({ nodeEnv: "production" }, registry, "env");
  expect(refused.exitCode).toBe(78);
  expect(refused.ready).toBe(false);
  expect(refused.stderr).toContain("test hooks are only allowed when NODE_ENV=test");

  const faults = createFaultsFactory({ nodeEnv: "test" });
  for (const kind of faults.kinds()) {
    const made = faults.create(kind, faults.exampleConfig(kind));
    expect(typeof made.port.hit).toBe("function");
    expect(typeof made.port.pause).toBe("function");
    await made.dispose();
    await made.dispose();
  }
  const badFault = codeOf(() => faults.create("env", { fault: "secret-value" }));
  expect(badFault).toContain("factory_invalid_config");
  expect(badFault).toContain("/fault");
  expect(badFault).not.toContain("secret-value");
  expect(codeOf(() => faults.create("nope", {}))).toContain("factory_unknown_kind");
  expect(codeOf(() => faults.register("none", { validate: () => [], create: () => ({ port: madePort() }) }))).toContain(
    "factory_duplicate_kind",
  );

  const scopes = createGoalScopeFactory();
  const helper = scopes.helper;
  const first = helper.create("memory", { goal_id: GOAL_A });
  const again = helper.create("memory", { goal_id: GOAL_A });
  expect(again.port).toBe(first.port);
  await first.dispose();
  await first.dispose();
  const reopened = helper.create("memory", { goal_id: GOAL_A });
  expect(reopened.port).not.toBe(first.port);
  const badGoal = codeOf(() => helper.create("memory", { goal_id: "secret-value" }));
  expect(badGoal).toContain("factory_invalid_config");
  expect(badGoal).toContain("/goal_id");
  expect(badGoal).not.toContain("secret-value");
  expect(codeOf(() => helper.create("nope", {}))).toContain("factory_unknown_kind");
  expect(codeOf(() => helper.register("memory", { validate: () => [], create: () => ({ port: first.port }) }))).toContain(
    "factory_duplicate_kind",
  );

  vi.stubEnv("NODE_ENV", "production");
  try {
    expect(codeOf(() => faults.create("fake", {}))).toContain("factory_fake_in_production");
    expect(codeOf(() => helper.create("fake", {}))).toContain("factory_fake_in_production");
  } finally {
    vi.unstubAllEnvs();
  }
});

function madePort(): { hit(): void; pause(): Promise<void> } {
  return { hit() {}, async pause() {} };
}
