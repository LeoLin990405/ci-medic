// R6-04 / R7-06: turn ids carry 80 bits of CSPRNG entropy; one real AbortSignal is shared by the
// context build, the runtime, the gate and the local turn timer; the turn-open and settle
// transactions fold the backlog under the lock before deciding; the runtime's tool report becomes a
// valid C1 draft. Every case runs real code against the strict frozen-port double (r7-store.ts);
// nothing here reads source text.
import { formalAllowedTools, formalDetectRunaway, flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { afterEach, expect, it, vi } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { GOAL, KILL, TASK } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event, type R7Store } from "./r7-store.js";

const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => {
  unhandled.push(reason);
});

afterEach(async () => {
  await flushTicks(6);
  expect(unhandled, "no unhandled promise rejection").toEqual([]);
});

const event = (goalSeq: number, type: string, payload: Record<string, unknown> = {}): R7Event => ({
  goal_seq: goalSeq,
  type,
  id: r7EventId(goalSeq),
  causation_id: null,
  payload,
});

const RECEIVED = (turnTimeoutMs = 5_000): R7Event =>
  event(1, "goal.received", {
    objective: "fix the off-by-one",
    budget: { max_tokens: 100_000, max_agent_turns: 4, max_worker_runs: 2, max_wall_clock_s: 600 },
    limits_snapshot: { turn_timeout_ms: turnTimeoutMs, turn_token_reserve: 60_000 },
  });
const POLICY_ALLOWED: R7Event = event(2, "policy.allowed", {
  decision_event_id: r7EventId(1),
  turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5FBV",
  tool: "classify",
  flags: ["small"],
});
const OPERATOR_KILL: R7Event = event(3, "operator.kill", { scope: "goal", request_id: "r_01ARZ3NDEKTSV4RRFFQ69G5FAV", kill_id: KILL });
const DECISION = {
  kind: "decision",
  name: "dispatch",
  decision: { tool: "dispatch", args: { objective: "fix the off-by-one", scope_globs: ["src/**"] } },
  usage: { input_tokens: 3, output_tokens: 1 },
};

/** A C3 double whose state remembers every event it folded, so a test can see what was stepped. */
function foldingMachine(projectionOf: (seen: readonly string[]) => Record<string, unknown>) {
  const stepped: string[] = [];
  return {
    stepped,
    Goal: {
      rehydrate(events: R7Event[]) {
        return { seen: events.map((row) => row.type) };
      },
    },
    step(state: { seen?: string[] }, seen: R7Event) {
      stepped.push(seen.type);
      return { state: { seen: [...(state.seen ?? []), seen.type] }, effects: [] };
    },
    projection(state: { seen?: string[] }) {
      return {
        state: "classify",
        size: "small",
        outcome: null,
        stop_reason: null,
        spent: { tokens: (state.seen ?? []).length, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
        awaiting: { phase: "classify", attempt: 1, awaiting_seq: 2 },
        guard_narrowed: false,
        tasks: [],
        ...projectionOf(state.seen ?? []),
      };
    },
    detectRunaway: formalDetectRunaway,
    allowedTools: formalAllowedTools,
    emergencyStop() {
      return [];
    },
    Policy: { check() { return { allow: true, flags: [] }; } },
  };
}

const typesOf = (store: R7Store): string[] => store.state.events.map((row) => String(row.type));

it("generateTurnId: a 26-character Crockford id whose 16 random characters come from node:crypto, not Math.random", async () => {
  const { generateTurnId, isTurnId } = await importAllOrFail("src/orchestration/application/turn-id.ts", [
    "generateTurnId",
    "isTurnId",
  ]);
  const fixed = 1_700_000_000_000;
  expect(generateTurnId(fixed, () => new Uint8Array(10))).toMatch(/^turn_[0-9A-HJKMNP-TV-Z]{26}$/);
  expect(isTurnId(generateTurnId(fixed, () => new Uint8Array(10)))).toBe(true);
  expect(generateTurnId(fixed, () => new Uint8Array(10))).not.toBe(generateTurnId(fixed + 1, () => new Uint8Array(10)));

  // With Math.random pinned, ids made in the same millisecond are still all distinct: the
  // entropy does not come from it. (The old generator returned the same id 2000 times here.)
  const original = Math.random;
  Math.random = () => 0;
  try {
    const ids = new Set<string>();
    const tails = new Set<string>();
    for (let index = 0; index < 2_000; index += 1) {
      const id = generateTurnId(fixed);
      expect(id).toMatch(/^turn_[0-9A-HJKMNP-TV-Z]{26}$/);
      ids.add(id);
      tails.add(id.slice(-16));
    }
    expect(ids.size).toBe(2_000);
    expect(tails.size).toBe(2_000);
    // All 80 random bits vary: no position is pinned, and every symbol of the alphabet shows up.
    const symbols = new Set<string>();
    for (const tail of tails) for (const char of tail) symbols.add(char);
    expect([...symbols].sort()).toEqual([..."0123456789ABCDEFGHJKMNPQRSTVWXYZ"].sort());
    for (let position = 0; position < 16; position += 1) {
      expect(new Set([...tails].map((tail) => tail[position])).size).toBe(32);
    }
  } finally {
    Math.random = original;
  }
  // The timestamp is the leading 10 characters after the prefix (Crockford base 32 of milliseconds).
  const a = generateTurnId(fixed, () => new Uint8Array(16));
  const b = generateTurnId(fixed, () => new Uint8Array(16));
  expect(a.slice(0, 15)).toBe(b.slice(0, 15));
  expect(a.slice(0, 15)).not.toBe(generateTurnId(fixed + 32 ** 9, () => new Uint8Array(16)).slice(0, 15));
});

it("one real AbortSignal is shared by the context build, the runtime, the gate and the local turn timer", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  // The host's local turn timer is a setTimeout: it is driven by the test, so "not yet aborted"
  // does not race a wall clock under a loaded run. setImmediate (the store double and flushTicks) stays real.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const store = r7Store({ events: [RECEIVED(30), POLICY_ALLOWED], cursor: 0, goalsToAdvance: [GOAL] });
    // One timed-out turn is recorded once; the Goal then waits (no further turn is needed here).
    const machine = foldingMachine((seen) => ({ needs_turn: !seen.includes("agent.turn.failed") }));
    let buildSignal: unknown;
    let requestSignal: unknown;
    let optionsSignal: unknown;
    let running: (() => void) | undefined;
    const ran = new Promise<void>((resolve) => {
      running = resolve;
    });
    const domain = {
      ...machine,
      EventStoreFactory: { create: () => store },
      AgentRuntime: {
        runTurn(request: { signal?: unknown }, opts?: { signal?: unknown }) {
          requestSignal = request.signal;
          optionsSignal = opts?.signal;
          running?.();
          return new Promise(() => undefined);
        },
      },
      ContextBuilder: {
        build(_input: unknown, signal: unknown) {
          buildSignal = signal;
          return { prompt_version: "p7", system: "s", user: "u" };
        },
      },
    };
    const wired = wireLiveHost({
      domain,
      registry: wireTestRegistry(),
      faults: { hit() {}, async pause() {} },
      holder: "host-1",
      storeKind: "fake",
      storeConfig: {},
    });
    expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
    if (!wired.ok) return;
    await wired.started;
    try {
      wired.host.doorbell();
      await ran;
      await flushTicks(6);
      expect(buildSignal).toBe(requestSignal);
      expect(optionsSignal).toBe(requestSignal);
      const signal = requestSignal as { aborted: boolean; reason?: unknown; addEventListener?: unknown };
      // A real AbortSignal (C5 listens for "abort" and reads `reason`), not a bare flag.
      expect(typeof signal?.addEventListener).toBe("function");
      expect(signal.aborted).toBe(false);
      // The in-process timer of limits_snapshot.turn_timeout_ms (30 ms here) aborts that very
      // signal, and nothing else does before it.
      vi.advanceTimersByTime(29);
      expect(signal.aborted).toBe(false);
      vi.advanceTimersByTime(1);
      expect(signal.aborted).toBe(true);
      expect(signal.reason).toBe("turn_timeout");
      // Exactly one turn_timeout failure was recorded for the turn (C4-TURN-04).
      await flushTicks(20);
      expect(store.state.events.filter((row) => row.type === "agent.turn.failed")).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await wired.host.closeClaims();
    }
    expect(store.violations).toEqual([]);
    expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
  } finally {
    vi.useRealTimers();
  }
});

it("the turn-open transaction folds the backlog first: a kill committed during the context build stops the turn", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const store = r7Store({ events: [RECEIVED(), POLICY_ALLOWED], cursor: 0, goalsToAdvance: [GOAL] });
  const machine = foldingMachine((seen) => ({
    state: seen.includes("operator.kill") ? "stopped" : "classify",
    stop_reason: seen.includes("operator.kill") ? "kill_switch" : null,
    needs_turn: !seen.includes("operator.kill"),
  }));
  let builds = 0;
  let runs = 0;
  const domain = {
    ...machine,
    EventStoreFactory: { create: () => store },
    AgentRuntime: {
      async runTurn() {
        runs += 1;
        return DECISION;
      },
    },
    ContextBuilder: {
      build() {
        builds += 1;
        // requestKill(g) commits while this host is busy building the context (C4-TURN-01a row 5).
        store.commitEvents([{ ...OPERATOR_KILL, goal_seq: store.state.events.length + 1 }]);
        store.state.goal = { ...store.state.goal, kill_requested: true };
        return { prompt_version: "p7", system: "s", user: "u" };
      },
    },
  };
  const wired = wireLiveHost({
    domain,
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-1",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.doorbell();
  await flushTicks(60);
  expect(builds).toBe(1);
  // Under the lock the backlog (operator.kill) is stepped first; no turn starts for a killed Goal.
  expect(runs).toBe(0);
  expect(typesOf(store)).toEqual(["goal.received", "policy.allowed", "operator.kill"]);
  expect(store.state.cursor).toBe(3);
  expect(store.state.projections.at(-1)?.patch).toMatchObject({ state: "stopped", stop_reason: "kill_switch" });
  expect(store.violations).toEqual([]);
  expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
});

it("the settle transaction folds unfolded events first, steps the decision on that fold, and never moves the cursor past an unfolded event", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const store = r7Store({ events: [RECEIVED(), POLICY_ALLOWED], cursor: 0, goalsToAdvance: [GOAL] });
  const machine = foldingMachine((seen) => ({ state: seen.includes("agent.decision") ? "dispatch" : "classify", needs_turn: !seen.includes("agent.decision") }));
  const domain = {
    ...machine,
    EventStoreFactory: { create: () => store },
    AgentRuntime: { async runTurn() { return DECISION; } },
    ContextBuilder: { build() { return { prompt_version: "p7", system: "s", user: "u" }; } },
  };
  const wired = wireLiveHost({
    domain,
    registry: wireTestRegistry(),
    faults: {
      hit() {},
      // Another writer commits a worker.output between the batch and the turn-open transaction.
      async pause(point: string) {
        if (point !== "turn.after_context_build") return;
        store.commitEvents([{ ...event(store.state.events.length + 1, "worker.output", { task_id: "t_01ARZ3NDEKTSV4RRFFQ69G5FAV", stream: "stdout", line: 1 }) }]);
      },
    },
    holder: "host-1",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.doorbell();
  await flushTicks(80);
  expect(typesOf(store)).toEqual([
    "goal.received",
    "policy.allowed",
    "worker.output",
    "agent.turn.started",
    "agent.decision",
    "policy.allowed",
  ]);
  // Every persisted event was stepped exactly once, in order, before the cursor moved past it.
  expect(machine.stepped.filter((type) => type !== "goal.received")).toEqual([
    "policy.allowed",
    "worker.output",
    "agent.turn.started",
    "agent.decision",
    "policy.allowed",
  ]);
  expect(store.state.cursor).toBe(store.state.events.length);
  // The projection is C3 projection(state) of the fold that includes the decision.
  expect(store.state.projections.at(-1)?.patch).toMatchObject({
    state: "dispatch",
    spent: { tokens: 6 },
    needs_turn: false,
    projection_source: "normal",
  });
  expect(store.violations).toEqual([]);
  expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
});

it("onEvent turns the runtime's tool report into a valid C1 draft, commits it under the lock, and rejects a killed or late write", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const { validator } = await importAllOrFail("src/shared-kernel/index.ts", ["validator"]);
  const SECRET = "sk-synthetic-key-0123456789abcdef";
  const store = r7Store({ events: [RECEIVED(), POLICY_ALLOWED], cursor: 0, goalsToAdvance: [GOAL] });
  const machine = foldingMachine((seen) => ({ state: seen.includes("agent.decision") ? "dispatch" : "classify", needs_turn: !seen.includes("agent.decision") }));
  let sink: ((event: unknown, signal?: unknown) => Promise<void>) | undefined;
  let committedWhenReported: string[] = [];
  const domain = {
    ...machine,
    EventStoreFactory: { create: () => store },
    AgentRuntime: {
      async runTurn(request: { onEvent?: typeof sink }) {
        sink = request.onEvent;
        await request.onEvent?.({ kind: "tool_called", step: 1, tool: "get_goal", preview: `objective ${SECRET}` });
        // The report resolved only once its event is committed.
        committedWhenReported.push(String(store.state.events.at(-1)?.type));
        await request.onEvent?.({ kind: "tool_returned", step: 1, tool: "get_goal", preview: "ok", ok: true });
        committedWhenReported.push(String(store.state.events.at(-1)?.type));
        return DECISION;
      },
    },
    ContextBuilder: { build() { return { prompt_version: "p7", system: "s", user: "u" }; } },
  };
  const wired = wireLiveHost({
    domain,
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-1",
    storeKind: "fake",
    storeConfig: {},
    knownSecrets: [SECRET],
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.doorbell();
  await flushTicks(80);
  expect(committedWhenReported).toEqual(["agent.tool.called", "agent.tool.returned"]);
  expect(typesOf(store)).toEqual([
    "goal.received",
    "policy.allowed",
    "agent.turn.started",
    "agent.tool.called",
    "agent.tool.returned",
    "agent.decision",
    "policy.allowed",
  ]);
  const started = store.state.events.find((row) => row.type === "agent.turn.started");
  // The row C2 persisted is flat: the turn id is a field of the row itself.
  const turnId = String((started?.payload as { turn_id?: string } | undefined)?.turn_id ?? started?.turn_id);
  const called = store.state.events.find((row) => row.type === "agent.tool.called");
  const returned = store.state.events.find((row) => row.type === "agent.tool.returned");
  const calledBody = (called?.payload ?? called) as Record<string, unknown>;
  const returnedBody = (returned?.payload ?? returned) as Record<string, unknown>;
  // C1-CON-05 payloads; the preview is redacted before it is persisted.
  const calledPayload = {
    turn_id: calledBody["turn_id"],
    step: calledBody["step"],
    tool: calledBody["tool"],
    args_preview: calledBody["args_preview"],
  };
  const returnedPayload = {
    turn_id: returnedBody["turn_id"],
    step: returnedBody["step"],
    tool: returnedBody["tool"],
    ok: returnedBody["ok"],
    result_preview: returnedBody["result_preview"],
  };
  expect(validator("events/agent.tool.called.v1.schema.json")(calledPayload)).toMatchObject({ ok: true });
  expect(validator("events/agent.tool.returned.v1.schema.json")(returnedPayload)).toMatchObject({ ok: true });
  expect(calledBody).toMatchObject({ turn_id: turnId, step: 1, tool: "get_goal" });
  expect(String(calledBody["args_preview"])).toContain("[REDACTED:known_secret]");
  expect(JSON.stringify(store.state.events)).not.toContain(SECRET);
  expect(returnedBody).toMatchObject({ turn_id: turnId, step: 1, tool: "get_goal", ok: true, result_preview: "ok" });
  // Each tool event carries its own deterministic idempotency key.
  expect(called?.idem_key).toBe(`tool:${turnId}:1:called`);
  expect(returned?.idem_key).toBe(`tool:${turnId}:1:returned`);
  expect(store.violations).toEqual([]);
  // The turn is closed now: its late report is rejected and appends nothing.
  const before = store.state.events.length;
  await expect(sink?.({ kind: "tool_called", step: 2, tool: "read_evidence", preview: "x" })).rejects.toMatchObject({ code: "ToolWriteRejected" });
  expect(store.state.events).toHaveLength(before);
  expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
});

it("a tool report is rejected once the Goal is killed, and the persisted kill is what decides", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const store = r7Store({ events: [RECEIVED(), POLICY_ALLOWED], cursor: 0, goalsToAdvance: [GOAL] });
  const machine = foldingMachine((seen) => ({
    state: seen.includes("operator.kill") ? "stopped" : "classify",
    stop_reason: seen.includes("operator.kill") ? "kill_switch" : null,
    needs_turn: !seen.includes("operator.kill") && !seen.includes("agent.decision"),
  }));
  let sink: ((event: unknown, signal?: unknown) => Promise<void>) | undefined;
  let runs = 0;
  const domain = {
    ...machine,
    EventStoreFactory: { create: () => store },
    AgentRuntime: {
      async runTurn(request: { onEvent?: typeof sink }) {
        runs += 1;
        sink = request.onEvent;
        // requestKill(g) commits while the turn is running, before the first tool report.
        store.commitEvents([{ ...OPERATOR_KILL, goal_seq: store.state.events.length + 1 }]);
        store.state.goal = { ...store.state.goal, kill_requested: true };
        await expect(request.onEvent?.({ kind: "tool_called", step: 1, tool: "get_goal", preview: "p" })).rejects.toMatchObject({ code: "ToolWriteRejected" });
        return { kind: "aborted", abort_reason: "kill", usage: { input_tokens: 0, output_tokens: 0 } };
      },
    },
    ContextBuilder: { build() { return { prompt_version: "p7", system: "s", user: "u" }; } },
  };
  const wired = wireLiveHost({
    domain,
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-1",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.doorbell();
  await flushTicks(80);
  expect(runs).toBe(1);
  expect(typesOf(store)).toEqual(["goal.received", "policy.allowed", "agent.turn.started", "operator.kill"]);
  expect(store.state.projections.at(-1)?.patch).toMatchObject({ state: "stopped", stop_reason: "kill_switch" });
  expect(store.violations).toEqual([]);
  expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
});

it("a registered kill whose operator.kill is not yet written makes the settle roll back and resume the kill: nothing of the decision is appended or settled (R50)", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const store = r7Store({
    events: [RECEIVED(), POLICY_ALLOWED],
    cursor: 0,
    goalsToAdvance: [GOAL],
    killPending: [{ goal_id: GOAL, kill_id: KILL }],
  });
  const machine = foldingMachine((seen) => ({
    state: seen.includes("operator.kill") ? "stopped" : "classify",
    stop_reason: seen.includes("operator.kill") ? "kill_switch" : null,
    needs_turn: !seen.includes("operator.kill") && !seen.includes("agent.decision"),
  }));
  const domain = {
    ...machine,
    EventStoreFactory: { create: () => store },
    AgentRuntime: {
      async runTurn() {
        // A global kill is registered while the turn runs: the Goal row is flagged, and C2 has not
        // appended this member's operator.kill yet.
        store.state.goal = { ...store.state.goal, kill_requested: true };
        return DECISION;
      },
    },
    ContextBuilder: { build() { return { prompt_version: "p7", system: "s", user: "u" }; } },
  };
  const wired = wireLiveHost({
    domain,
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-1",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.doorbell();
  await flushTicks(80);
  // The decision is neither appended nor settled, and the host does not forge the member's event.
  expect(typesOf(store)).toEqual(["goal.received", "policy.allowed", "agent.turn.started"]);
  // C2 is asked to resume the registered kill; C2 then writes the member's operator.kill.
  expect(store.calls.resumed).toEqual([KILL]);
  expect(store.state.cursor).toBe(3);
  store.commitEvents([{ ...OPERATOR_KILL, goal_seq: store.state.events.length + 1 }]);
  wired.host.doorbell();
  await flushTicks(80);
  expect(typesOf(store)).toEqual(["goal.received", "policy.allowed", "agent.turn.started", "operator.kill"]);
  expect(store.state.cursor).toBe(4);
  expect(store.state.projections.at(-1)?.patch).toMatchObject({ state: "stopped", stop_reason: "kill_switch" });
  // A killed Goal gets no second turn.
  expect(store.state.events.filter((row) => row.type === "agent.turn.started")).toHaveLength(1);
  expect(store.violations).toEqual([]);
  expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
});

it("a backlog larger than one batch is left to the advance: no turn event lands beyond unfolded events and nothing is stepped twice", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const store = r7Store({ events: [RECEIVED(), POLICY_ALLOWED], cursor: 0, goalsToAdvance: [GOAL] });
  const machine = foldingMachine((seen) => ({ state: seen.includes("agent.decision") ? "dispatch" : "classify", needs_turn: !seen.includes("agent.decision") }));
  const FLOOD = 250;
  const OUTPUTS = Array.from({ length: FLOOD }, () => "worker.output");
  let flooded = false;
  const domain = {
    ...machine,
    EventStoreFactory: { create: () => store },
    AgentRuntime: { async runTurn() { return DECISION; } },
    ContextBuilder: { build() { return { prompt_version: "p7", system: "s", user: "u" }; } },
  };
  const wired = wireLiveHost({
    domain,
    registry: wireTestRegistry(),
    faults: {
      hit() {},
      // A Worker reports one burst of output while the context of the first attempt is built.
      async pause(point: string) {
        if (point !== "turn.after_context_build" || flooded) return;
        flooded = true;
        const first = store.state.events.length + 1;
        store.commitEvents(OUTPUTS.map((_type, index) =>
          event(first + index, "worker.output", { task_id: TASK, stream: "stdout", line: index + 1 })));
      },
    },
    holder: "host-1",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.doorbell();
  await flushTicks(80);
  // More unfolded events than one turn transaction may step: it opens nothing and steps nothing.
  expect(typesOf(store)).toEqual(["goal.received", "policy.allowed", ...OUTPUTS]);
  expect(store.state.cursor).toBe(2);
  expect(machine.stepped).toEqual(["goal.received", "policy.allowed"]);
  // The next advance folds one batch (200); the turn transaction that follows steps the remaining
  // 50 under the lock, and only then appends the turn's own events.
  wired.host.doorbell();
  await flushTicks(120);
  expect(typesOf(store)).toEqual([
    "goal.received",
    "policy.allowed",
    ...OUTPUTS,
    "agent.turn.started",
    "agent.decision",
    "policy.allowed",
  ]);
  expect(machine.stepped).toEqual([
    "goal.received",
    "policy.allowed",
    ...OUTPUTS,
    "agent.turn.started",
    "agent.decision",
    "policy.allowed",
  ]);
  expect(store.state.cursor).toBe(store.state.events.length);
  expect(store.state.projections.at(-1)?.patch).toMatchObject({
    state: "dispatch",
    spent: { tokens: 255 },
    needs_turn: false,
    projection_source: "normal",
  });
  expect(store.violations).toEqual([]);
  expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
});

it("a decision for a turn that persisted events already closed is dropped under the lock and nothing of it is appended", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const store = r7Store({ events: [RECEIVED(), POLICY_ALLOWED], cursor: 0, goalsToAdvance: [GOAL] });
  const machine = foldingMachine((seen) => ({
    state: seen.includes("agent.decision") ? "dispatch" : "classify",
    needs_turn: !seen.includes("agent.decision") && !seen.includes("agent.turn.failed"),
  }));
  const domain = {
    ...machine,
    EventStoreFactory: { create: () => store },
    AgentRuntime: {
      async runTurn(request: { turn_id?: string }) {
        // The persisted turn timer fired and the state machine closed this turn while the runtime
        // was still busy; its late decision must not be appended or settled (C4-TURN-03a row 5).
        store.commitEvents([{
          ...event(store.state.events.length + 1, "agent.turn.failed", {
            turn_id: request.turn_id,
            phase: "classify",
            kind: "turn_timeout",
            detail: "turn_timeout",
            invalid_args_preview: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          }),
          turn_id: request.turn_id,
        }]);
        return DECISION;
      },
    },
    ContextBuilder: { build() { return { prompt_version: "p7", system: "s", user: "u" }; } },
  };
  const wired = wireLiveHost({
    domain,
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-1",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.doorbell();
  await flushTicks(80);
  expect(typesOf(store)).toEqual(["goal.received", "policy.allowed", "agent.turn.started", "agent.turn.failed"]);
  // The closing event is folded and the cursor reaches it; the decision is not appended.
  expect(store.state.cursor).toBe(4);
  expect(machine.stepped.filter((type) => type !== "goal.received")).toEqual([
    "policy.allowed",
    "agent.turn.started",
    "agent.turn.failed",
  ]);
  expect(store.violations).toEqual([]);
  expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
});
