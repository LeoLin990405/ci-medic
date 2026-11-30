// R33 rework: a cancelled recovery claim must not crash the process (R33-01); each recovery
// fence keeps its own 5s budget and a later hung episode still stops the host (R33-02); ordinary
// claimCommands joins the shutdown drain (R33-03); periodic kill lists abort and exhaust into a
// controlled stop (R33-04); a narrow_tools commit between context build and the lock rebuilds
// allowed_tools (R33-05).
import { once } from "node:events";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { buildLiveHostPorts } from "../../../../src/orchestration/application/live-host-ports.js";
import { createOrchestrationHost, serveUntilSignal } from "../../../../src/orchestration/application/host.js";
import { prepareTurn } from "../../../../src/orchestration/application/turn.js";
import { flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { GOAL, KILL, OUTBOX, OUTBOX_B, OUTBOX_C, TASK } from "./r7-ids.js";

const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => {
  unhandled.push(reason);
});

afterEach(async () => {
  await flushTicks(8);
  try {
    expect(unhandled, "no unhandled promise rejection").toEqual([]);
  } finally {
    unhandled.length = 0;
  }
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => {
  globalThis.setTimeout(resolve, ms);
});

const SECRET = "r33-secret-token";
const OUTBOX_D = "o_01ARZ3NDEKTSV4RRFFQ69G5FDV";
const OUTBOX_E = "o_01ARZ3NDEKTSV4RRFFQ69G5FEV";
const OUTBOX_F = "o_01ARZ3NDEKTSV4RRFFQ69G5FFV";
const OUTBOX_G = "o_01ARZ3NDEKTSV4RRFFQ69G5FGV";
const liveFacts = { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
const deadFacts = { live: false, kill_requested: false, goal_terminal: false, stop_requested: false };
const stopRow = (outbox: string, token: string) => ({
  goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: outbox, claim_token: token, task_id: TASK,
});

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function stopLaneHost(store: unknown, timeScale = 0.05, extra: Record<string, unknown> = {}) {
  const registry = wireTestRegistry();
  const hooks = { wake: () => {}, unsubs: [] as Array<() => void> };
  const ports = buildLiveHostPorts(
    {
      store,
      executors: { get: (kind: string) => registry.create(kind).port },
      faults: { hit() {}, async pause() {} },
      machine: {
        rehydrate() { return {}; },
        step() { return { state: {}, effects: [] }; },
        projection() { return { state: "working", needs_turn: false }; },
        emergencyStop() { return []; },
      },
      policy: { check() { return { allow: true }; } },
      runtime: { async runTurn() { return {}; } },
      contextBuilder: { build() { return { prompt_version: "p33", system: "s", user: "u" }; } },
      holder: "host-r33",
      timeScale,
      maxWorkers: 2,
      ...extra,
    } as never,
    hooks,
  );
  const host = createOrchestrationHost(ports);
  hooks.wake = () => host.doorbell();
  return { host, ports };
}

const signalSource = (arm: (fire: () => void) => void) => ({
  once(event: "SIGINT" | "SIGTERM", listener: () => void) {
    if (event === "SIGTERM") arm(listener);
  },
});

async function until(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the r33 subject");
    await sleep(15);
  }
}

// R33-01: the recovery claimCommands rejects when its abort lands. The derived finally promise
// must not surface as an unhandled rejection, the diagnostic is scrubbed, and shutdown still
// disposes and exits 0.
it("R33-01 a recovery claim rejected on cancel drains, scrubs, and exits 0", async () => {
  const order: string[] = [];
  const wedges = [0, 1, 2, 3].map(() => deferred<unknown[]>());
  const lines: string[] = [];
  let stopPulls = 0;
  const store = {
    claimCommands(input: {
      kinds: readonly string[];
      signal?: { aborted?: boolean; addEventListener?(type: "abort", listener: () => void): void };
    }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      stopPulls += 1;
      const wedge = wedges[stopPulls - 1];
      if (wedge !== undefined) return wedge.promise;
      return new Promise<unknown[]>((_resolve, reject) => {
        const fail = () => {
          order.push("reject");
          reject(Object.assign(new Error(`cancel ${SECRET}`), { code: "StoreUnavailable" }));
        };
        if (input.signal?.aborted === true) {
          fail();
          return;
        }
        input.signal?.addEventListener?.("abort", fail);
      });
    },
    completeCommand() {
      return Promise.resolve({ ok: true });
    },
    failCommand() {
      return Promise.resolve({ ok: true });
    },
    async releaseLease() {
      return true;
    },
    async dispose() {
      order.push("dispose");
    },
    assertCommandLive() {
      return Promise.resolve(liveFacts);
    },
  };
  const { host } = stopLaneHost(store, 0.05, {
    knownSecrets: [SECRET],
    onExecutorError(line: string) {
      lines.push(line);
    },
  });
  host.doorbell();
  for (let poll = 0; poll < 30 && stopPulls < 4; poll += 1) {
    await sleep(10);
    host.doorbell();
  }
  expect(stopPulls, "four stop pulls wedge the lane").toBe(4);
  await sleep(2_200);
  host.doorbell();
  await until(() => order.includes("reject"), 3_000);
  expect(lines.join("\n"), "the cancellation is logged").not.toBe("");
  expect(lines.join("\n"), "the secret does not reach the diagnostic").not.toContain(SECRET);
  expect(unhandled, "the rejected probe is not an unhandled rejection").toEqual([]);
  for (const wedge of wedges) wedge.resolve([]);
  await flushTicks(8);
  let fire: (() => void) | undefined;
  const exit = serveUntilSignal({
    nodeEnv: "test",
    host,
    signals: signalSource((listener) => {
      fire = listener;
    }),
  });
  fire?.();
  await expect(exit).resolves.toBe(0);
  expect(order, "shutdown disposes after the rejected recovery claim settles").toEqual(["reject", "dispose"]);
}, 20_000);

it("R33-01 a recovery claim rejected on cancel does not crash a throw-mode child", async () => {
  const child = spawn(
    process.execPath,
    ["--unhandled-rejections=throw", "--experimental-strip-types", join("tests", "unit", "orchestration", "application", "r33-recovery-reject-child.ts")],
    { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const exited = once(child, "exit");
  const outcome = await Promise.race([exited, sleep(15_000).then(() => "alive" as const)]);
  if (outcome === "alive") {
    child.kill("SIGKILL");
    await once(child, "exit");
  }
  const detail = `stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`;
  expect(outcome, detail).not.toBe("alive");
  expect(stderr, detail).not.toContain(SECRET);
  expect(stderr, detail).not.toContain("UnhandledPromiseRejection");
  expect(outcome[0], detail).toBe(0);
  const parsed = JSON.parse(stdout.trim()) as { code: number; disposed: boolean; scrubbed: boolean };
  expect(parsed.code, detail).toBe(0);
  expect(parsed.disposed, detail).toBe(true);
  expect(parsed.scrubbed, detail).toBe(true);
}, 20_000);

// R33-02a: probe 2 keeps its own budget after probe 1 times out. A live answer inside that budget
// still executes. timeScale 0.5 makes the fence budget 2.5s and the recovery gap stays 2s.
it("R33-02 a second recovery probe that answers inside its own budget executes the stop", async () => {
  let releaseFirst!: (rows: unknown[]) => void;
  const firstPull = new Promise<unknown[]>((resolve) => {
    releaseFirst = resolve;
  });
  const completed: string[] = [];
  let abortedBeforeReply = false;
  let stopClaims = 0;
  const store = {
    claimCommands(input: { kinds: readonly string[] }) {
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      stopClaims += 1;
      if (stopClaims === 1) return firstPull;
      return Promise.resolve([]);
    },
    assertCommandLive(_outboxId: string, token: string, opts?: { signal?: { aborted?: boolean } }) {
      if (token !== "tok-valid") return new Promise(() => undefined);
      return new Promise((resolve) => {
        globalThis.setTimeout(() => {
          abortedBeforeReply = opts?.signal?.aborted === true;
          resolve(liveFacts);
        }, 1_500);
      });
    },
    completeCommand(_outboxId: string, token: string) {
      completed.push(token);
      return Promise.resolve({ ok: true });
    },
    failCommand() {
      return Promise.resolve({ ok: true });
    },
  };
  const { host } = stopLaneHost(store, 0.5);
  try {
    host.doorbell();
    await sleep(200);
    releaseFirst([
      stopRow(OUTBOX, "tok-s1"),
      stopRow(OUTBOX_B, "tok-s2"),
      stopRow(OUTBOX_C, "tok-s3"),
      stopRow(OUTBOX_D, "tok-s4"),
      stopRow(OUTBOX_E, "tok-hung"),
      stopRow(OUTBOX_F, "tok-valid"),
    ]);
    const started = Date.now();
    while (!completed.includes("tok-valid") && Date.now() - started < 8_000) await sleep(50);
    expect(completed, "probe 2's in-budget live answer executes").toEqual(["tok-valid"]);
    expect(abortedBeforeReply, "probe 1's timeout does not abort probe 2 early").toBe(false);
  } finally {
    host.closeClaims();
  }
}, 15_000);

// R33-02b: one settled live:false probe must not retire fatal detection. A later episode whose
// recovery probes all hang past the ceiling stops the served host without an external signal.
it("R33-02 a later hung recovery episode shuts the host down without SIGTERM", async () => {
  let releaseFirst!: (rows: unknown[]) => void;
  const firstPull = new Promise<unknown[]>((resolve) => {
    releaseFirst = resolve;
  });
  const logs: string[] = [];
  let stopClaims = 0;
  let disposed = 0;
  let callsAfterDispose = 0;
  const store = {
    claimCommands(input: { kinds: readonly string[] }) {
      if (disposed > 0) callsAfterDispose += 1;
      if (input.kinds[0] !== "stop_worker") return Promise.resolve([]);
      stopClaims += 1;
      if (stopClaims === 1) return firstPull;
      return Promise.resolve([]);
    },
    assertCommandLive(_outboxId: string, token: string) {
      if (token === "tok-stale") return Promise.resolve(deadFacts);
      return new Promise(() => undefined);
    },
    completeCommand() {
      return Promise.resolve({ ok: true });
    },
    failCommand() {
      return Promise.resolve({ ok: true });
    },
    async releaseLease() {
      return true;
    },
    async dispose() {
      disposed += 1;
    },
    listGoalsToAdvance() {
      if (disposed > 0) callsAfterDispose += 1;
      return [];
    },
    listIncompleteKills() {
      if (disposed > 0) callsAfterDispose += 1;
      return [];
    },
  };
  const { host } = stopLaneHost(store, 0.5, {
    executorLogger: {
      info() {},
      warn() {},
      error(line: string) {
        logs.push(line);
      },
    },
  });
  let fire: (() => void) | undefined;
  let stopped = false;
  const exit = serveUntilSignal({
    nodeEnv: "test",
    host,
    signals: signalSource((listener) => {
      fire = listener;
    }),
    schedule(tick) {
      const handle = globalThis.setInterval(() => {
        if (stopped) callsAfterDispose += 1;
        tick(Date.now());
      }, 40);
      return () => {
        stopped = true;
        globalThis.clearInterval(handle);
      };
    },
  });
  let code: number | "pending" = "pending";
  void exit.then((value) => {
    code = value;
  });
  host.doorbell();
  await sleep(200);
  releaseFirst([
    stopRow(OUTBOX, "tok-s1"),
    stopRow(OUTBOX_B, "tok-s2"),
    stopRow(OUTBOX_C, "tok-s3"),
    stopRow(OUTBOX_D, "tok-s4"),
    stopRow(OUTBOX_E, "tok-stale"),
    stopRow(OUTBOX_F, "tok-h1"),
    stopRow(OUTBOX_G, "tok-h2"),
  ]);
  const started = Date.now();
  while (code === "pending" && Date.now() - started < 12_000) await sleep(50);
  expect(logs.some((line) => line.includes("stop_verify.unrecoverable")), "the later episode is fatal").toBe(true);
  expect(code, "fatal shutdown resolves without SIGTERM").toBe(1);
  expect(stopped, "the ticker is stopped").toBe(true);
  expect(disposed, "the formal shutdown disposes the store once").toBe(1);
  fire?.();
  await sleep(150);
  expect(disposed, "a later SIGTERM does not shut down again").toBe(1);
  expect(callsAfterDispose, "the ticker does not call the disposed store").toBe(0);
}, 20_000);

function ordinaryStore(mode: "late" | "reject" | "hung") {
  const order: string[] = [];
  const lines: string[] = [];
  const state = { normalClaims: 0, disposed: false };
  let releaseLate: (rows: unknown[]) => void = () => undefined;
  const late = new Promise<unknown[]>((resolve) => {
    releaseLate = resolve;
  });
  const store = {
    claimCommands(input: {
      kinds: readonly string[];
      signal?: { aborted?: boolean; addEventListener?(type: "abort", listener: () => void): void };
    }) {
      if (input.kinds[0] === "stop_worker") return Promise.resolve([]);
      state.normalClaims += 1;
      if (mode === "hung") return new Promise(() => undefined);
      if (mode === "late") {
        return late.then((rows) => {
          order.push("claim");
          return rows;
        });
      }
      return new Promise<unknown[]>((_resolve, reject) => {
        const fail = () => {
          order.push("reject");
          reject(Object.assign(new Error(`cancel ${SECRET}`), { code: "StoreUnavailable" }));
        };
        if (input.signal?.aborted === true) {
          fail();
          return;
        }
        input.signal?.addEventListener?.("abort", fail);
      });
    },
    completeCommand() {
      return Promise.resolve({ ok: true });
    },
    failCommand() {
      return Promise.resolve({ ok: true });
    },
    async releaseLease() {
      return true;
    },
    async dispose() {
      state.disposed = true;
      order.push("dispose");
    },
  };
  return { store, order, lines, state, releaseLate };
}

async function shutdownOrdinary(mode: "late" | "reject" | "hung") {
  const subject = ordinaryStore(mode);
  const { host } = stopLaneHost(subject.store, 0.05, {
    knownSecrets: [SECRET],
    onExecutorError(line: string) {
      subject.lines.push(line);
    },
  });
  host.doorbell();
  await until(() => subject.state.normalClaims > 0, 2_000);
  let fire: (() => void) | undefined;
  const exit = serveUntilSignal({
    nodeEnv: "test",
    host,
    signals: signalSource((listener) => {
      fire = listener;
    }),
  });
  fire?.();
  return { ...subject, exit };
}

it("R33-03 an ordinary claimCommands that settles inside the drain disposes and exits 0", async () => {
  const subject = await shutdownOrdinary("late");
  await sleep(150);
  subject.releaseLate([]);
  await expect(subject.exit).resolves.toBe(0);
  expect(subject.order.includes("claim"), "the ordinary claim settled").toBe(true);
  expect(subject.order.at(-1), "dispose follows every ordinary claim").toBe("dispose");
}, 20_000);

it("R33-03 an ordinary claimCommands rejected on cancel drains, scrubs, and exits 0", async () => {
  const subject = await shutdownOrdinary("reject");
  await expect(subject.exit).resolves.toBe(0);
  expect(subject.order[0], "the rejection settles before dispose").toBe("reject");
  expect(subject.order, "dispose still runs").toContain("dispose");
  expect(subject.lines.join("\n"), "the cancellation is logged").not.toBe("");
  expect(subject.lines.join("\n")).not.toContain(SECRET);
  expect(unhandled).toEqual([]);
}, 20_000);

it("R33-03 an ordinary claimCommands hung past the drain does not dispose or exit 0", async () => {
  const subject = await shutdownOrdinary("hung");
  await expect(subject.exit).resolves.not.toBe(0);
  expect(subject.state.disposed, "a hung ordinary claim is not a clean drain").toBe(false);
}, 20_000);

const registeredKill = () => ({
  kill_id: KILL,
  registered_at: new Date(Date.now() - 60_000).toISOString(),
  pending_goal_ids: [GOAL],
});

// R33-04a: two listIncompleteKills calls honor abort. After they reject, the recovered backend's
// kill (registered more than 1s ago) is resumed. The scan passed an AbortSignal.
it("R33-04 aborted kill-list scans recover and resume a registered kill", async () => {
  const signals: AbortSignal[] = [];
  let lists = 0;
  let resumed = 0;
  const store = {
    timeScale: 0.05,
    nowMs: () => Date.now(),
    listIncompleteKills(input?: { signal?: AbortSignal }) {
      lists += 1;
      const signal = input?.signal;
      if (signal !== undefined) signals.push(signal);
      if (lists <= 2) {
        return new Promise<unknown[]>((_resolve, reject) => {
          const fail = () => reject(Object.assign(new Error("aborted"), { code: "Aborted" }));
          if (signal === undefined) return;
          if (signal.aborted === true) {
            fail();
            return;
          }
          signal.addEventListener("abort", fail, { once: true });
        });
      }
      return Promise.resolve([registeredKill()]);
    },
    resumeKill() {
      resumed += 1;
      return Promise.resolve({ goal_ids: [GOAL] });
    },
    claimCommands() {
      return Promise.resolve([]);
    },
    completeCommand() {
      return Promise.resolve({ ok: true });
    },
    failCommand() {
      return Promise.resolve({ ok: true });
    },
  };
  const { host } = stopLaneHost(store, 0.05);
  try {
    const started = Date.now();
    host.tick(started);
    while (resumed === 0 && Date.now() - started < 4_000) {
      await sleep(100);
      host.tick(Date.now());
    }
    expect(signals.length, "periodic scans pass an abort signal").toBeGreaterThan(0);
    expect(signals.every((signal) => signal instanceof AbortSignal), "the signal is a real AbortSignal").toBe(true);
    expect(resumed, "the recovered listing resumes the registered kill").toBeGreaterThan(0);
    expect(unhandled).toEqual([]);
  } finally {
    host.closeClaims();
  }
}, 12_000);

// R33-04b: both slots stay hung forever. Repeated scans must not return a stale empty list in
// silence; the host logs the exhaustion and shuts down.
it("R33-04 two permanently hung kill lists shut the host down with diagnostics", async () => {
  const signals: AbortSignal[] = [];
  const logs: string[] = [];
  let lists = 0;
  let resumed = 0;
  let disposed = 0;
  let callsAfterDispose = 0;
  const store = {
    timeScale: 0.05,
    nowMs: () => Date.now(),
    listIncompleteKills(input?: { signal?: AbortSignal }) {
      if (disposed > 0) callsAfterDispose += 1;
      lists += 1;
      const signal = input?.signal;
      if (signal !== undefined) signals.push(signal);
      return new Promise(() => undefined);
    },
    resumeKill() {
      resumed += 1;
      return Promise.resolve({ goal_ids: [GOAL] });
    },
    claimCommands() {
      if (disposed > 0) callsAfterDispose += 1;
      return Promise.resolve([]);
    },
    completeCommand() {
      return Promise.resolve({ ok: true });
    },
    failCommand() {
      return Promise.resolve({ ok: true });
    },
    async dispose() {
      disposed += 1;
    },
    listGoalsToAdvance() {
      if (disposed > 0) callsAfterDispose += 1;
      return [];
    },
  };
  const { host } = stopLaneHost(store, 0.05, {
    executorLogger: {
      info() {},
      warn() {},
      error(line: string) {
        logs.push(line);
      },
    },
  });
  let stopped = false;
  const exit = serveUntilSignal({
    nodeEnv: "test",
    host,
    signals: signalSource(() => undefined),
    schedule(tick) {
      const handle = globalThis.setInterval(() => {
        if (stopped) callsAfterDispose += 1;
        tick(Date.now());
      }, 100);
      return () => {
        stopped = true;
        globalThis.clearInterval(handle);
      };
    },
  });
  let code: number | "pending" = "pending";
  void exit.then((value) => {
    code = value;
  });
  const started = Date.now();
  while (code === "pending" && Date.now() - started < 8_000) await sleep(50);
  expect(signals.length, "the hung scans were issued with an abort signal").toBeGreaterThanOrEqual(2);
  expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true);
  expect(logs.some((line) => line.includes("kill_list.unrecoverable")), "exhaustion is logged").toBe(true);
  expect(code, "the host exits non-zero instead of starving").toBe(1);
  expect(resumed, "a stale cache does not resume the kill").toBe(0);
  expect(lists, "the shared ceiling stays at two underlying reads").toBeLessThanOrEqual(2);
  expect(stopped, "the ticker stops").toBe(true);
  expect(disposed, "formal shutdown disposes once").toBe(1);
  await sleep(150);
  expect(callsAfterDispose, "the ticker does not call the disposed store").toBe(0);
}, 15_000);

it("R33-05 a narrow_tools commit during context build rebuilds allowed_tools before runTurn", async () => {
  const builds: string[][] = [];
  const requests: Array<{ allowed_tools?: readonly string[]; tool_mode?: string }> = [];
  let locks = 0;
  let committedNarrow = false;
  const view = {
    goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    kill_requested: false,
    terminal: false,
    needs_turn: true,
    narrow_tools: false,
    open_turn_id: null,
    awaiting_seq: 7,
    phase: "classify",
    attempt: 2,
    max_tokens: 100_000,
    spent_tokens: 0,
    max_agent_turns: 4,
    spent_agent_turns: 0,
    turn_token_reserve: 60_000,
    turn_timeout_ms: 800,
    operator_kill_written: true,
  };
  await prepareTurn({
    view,
    newTurnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FDV",
    allowedTools: () => ["read_file", "finish", "stop", "write"],
    store: {
      withGoalTx(_goalId: string, run: (tx: { append: () => void }) => unknown) {
        locks += 1;
        return run({ append() {} });
      },
    },
    faults: {
      async pause(point: string) {
        if (point === "turn.after_context_build") committedNarrow = true;
      },
    },
    catchUp(current) {
      if (committedNarrow) current.narrow_tools = true;
    },
    builder: {
      build(input: { allowed_tools?: readonly string[] }) {
        builds.push([...(input.allowed_tools ?? [])]);
        return {
          prompt_version: "p33",
          allowed_tools: [...(input.allowed_tools ?? [])],
          system: "narrowed-system",
          user: "narrowed-user",
        };
      },
    },
    runtime: {
      runTurn(request: { allowed_tools?: readonly string[]; tool_mode?: string }) {
        requests.push({ allowed_tools: request.allowed_tools, tool_mode: request.tool_mode });
      },
    },
  });
  expect(builds[0], "the lock-free build still sees the wide tool list").toEqual(["read_file", "finish", "stop", "write"]);
  expect(builds.length, "the narrowed state is rebuilt outside the lock").toBeGreaterThanOrEqual(2);
  expect(builds[builds.length - 1], "the rebuild uses the narrowed tool list").toEqual(["finish", "stop"]);
  expect(locks, "the lock is released and taken again").toBeGreaterThanOrEqual(2);
  expect(requests, "runTurn receives only the narrowed tools").toEqual([
    { allowed_tools: ["finish", "stop"], tool_mode: "narrowed" },
  ]);
});
